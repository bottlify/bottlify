/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * spare-pages - pages of the run's memory for what the translator keeps or makes: those free
 * now and not wanted by another, never asked of the program's frames or the cache's bodies
 * and never waited for. A thread's end gives back those it holds (Cellar's repair).
 */

import { PAGE_BYTES } from '@bottlify/cellar';

/** @typedef {import('../emit/workspace.js').WorkspaceRun} WorkspaceRun */

/** Of the pages free now, the share one taker has: the rest are there for the program,
 * whose next page would else cost it a frame. */
const FREE_SHARE = 8;

/** Whether threads share the run's memory: one that grows alone detaches every view of it.
 * @param {WorkspaceRun | null | undefined} run @returns {run is WorkspaceRun} */
export const sharesPages = run=>!!run?.pages && typeof SharedArrayBuffer === 'function'
    && run.memory.buffer instanceof SharedArrayBuffer;

/** The most pages a taker may have now: none while another waits for pages, as those that
 * come free are its own. @param {WorkspaceRun['pages']} pages */
export const spareCount = pages=>(pages.demand() > 0 ? 0
    : Math.floor(pages.free() / FREE_SHARE));

/**
 * `length` spare pages in a row, or null. A take as long as the run another asked for would
 * be given that run, so it is none. Below a program's homes only where they are free:
 * `'stays'`, a take's own kind, has the cache's bodies leave there and waits for it.
 *
 * @param {WorkspaceRun} run @param {number} length @returns {number | null}  where they lie
 */
export function takeSpare({ pages }, length){
    const taken = length === pages.run()?.length ? null : pages.takeRun(length, 1, 'stays-here');
    return taken === null ? null : taken.page * PAGE_BYTES;
}

/**
 * `bytes` of the run to keep, no more than a page, where some are to spare; null for none.
 * Placed, as what is held long has to be: a page only taken is on its way to its place, and a
 * program's frame whose home it is waits for it until its commit is refused.
 *
 * @param {WorkspaceRun} run @param {number} bytes
 * @returns {number | null}  where they lie, given back by the run's `give`
 */
export function placeSpare(run, bytes){
    return spareCount(run.pages) === 0 ? null : placeOf(run, bytes);
}

/** `bytes` of the run, for which it puts out what it can; null for none.
 * @param {WorkspaceRun} run @param {number} bytes @returns {number | null} */
export function placeOf(run, bytes){
    try
    {
        return run.place(bytes, { name: 'emit' });
    }
    catch (e){
        if (/** @type {any} */ (e)?.name !== 'RoomRefused')
        {
            throw e;
        }
        return null;
    }
}

/** How long a place is asked for before a thread stands still for it: one the run took, and one
 * it did not, as another's stands there. Only who waits puts aside an ask nobody waits for. */
export const ASKED_MS = 1000;
const UNHEARD_MS = 30;

/** A place asked for: since when, by `performance.now()`, and as which ask of the run's.
 * @typedef {{ since: number, generation: number }} Ask */
/** @returns {Ask} */
export const newAsk = ()=>({ since: performance.now(), generation: 0 });

/**
 * `bytes` of the run where they are free now; else asked of the program's frames, which go out
 * meanwhile, and null: looked for again soon, they are there. The thread that asks runs the
 * program, so it stands for a place only once asking did not bring it.
 *
 * @param {WorkspaceRun} run @param {number} bytes @param {Ask} ask
 * @returns {number | null}
 */
export function placeOrAsk(run, bytes, ask){
    const at = placeNow(run, bytes);
    if (at !== null)
    {
        return at;
    }
    const { pages } = run;
    const heard = ask.generation !== 0 && pages?.runAsks?.(ask.generation) === true;
    if (!heard)
    {
        ask.generation = pages?.askRun?.(Math.ceil(bytes / PAGE_BYTES)) ?? 0;
    }
    if (performance.now() - ask.since < (ask.generation === 0 ? UNHEARD_MS : ASKED_MS))
    {
        return null;
    }
    // Stood for in vain it is asked for anew, not stood for at every look.
    const stood = placeOf(run, bytes);
    ask.since = performance.now();
    return stood;
}

/** `bytes` of the run free now, or null. @param {WorkspaceRun} run @param {number} bytes */
export function placeNow(run, bytes){
    try
    {
        const at = run.place(bytes, { name: 'emit', wait: false });
        return at < 0 ? null : at;
    }
    catch (e){
        if (/** @type {any} */ (e)?.name !== 'RoomRefused')
        {
            throw e;
        }
        return null;
    }
}

/** @param {WorkspaceRun} run @param {number} at @param {number} bytes */
export function giveSpare({ pages }, at, bytes){
    for (let page = at / PAGE_BYTES; page < (at + bytes) / PAGE_BYTES; page++)
    {
        pages.give(page);
    }
}
