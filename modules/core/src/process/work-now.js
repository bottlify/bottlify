/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What every process of a run did till now, to be held against a later answer: those of this
 * thread, and those in workers of their own over their links.
 *
 * cold: as a program's frames stop.
 */

/**
 * @typedef {{ at: number, instructions: number, interpreted: number, waiting: number,
 *     roomMs: number, threads: [number, string, number][], calls: [string, number][],
 *     paces: import('../layers/cpu/engine.js').PaceOver[] | null }} Did
 *     `at`: when it answered; `waiting`: addresses without a translation yet; `paces`: what each
 *     executor's time went to since the last answer, null where they did not tell in time
 * @typedef {Omit<Did, 'paces'> & { paces: Promise<Did['paces']> }} Doing
 * @typedef {{ id: number, image: string } & (Did | { why: string })} ProcessWork
 *     `why`: what it did is not known, and the reason
 */

/** The longest an executor is waited for, whatever the limit: what is counted without it is told
 * soon enough to be held against a later answer. */
const PACES_MS = 1000;

/**
 * What a promise gives, or `late` where it gives nothing in the limit.
 *
 * @template T, L
 * @param {Promise<T>} promise @param {number | undefined} limit  ms; without it, none
 * @param {L} late
 * @returns {Promise<T | L>}
 */
async function inTime(promise, limit, late){
    if (limit === undefined)
    {
        return promise;
    }
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    /** @type {Promise<L>} */
    const over = new Promise(resolve=>{ timer = setTimeout(()=>resolve(late), limit); });
    try
    {
        return await Promise.race([promise, over]);
    }
    finally {
        clearTimeout(timer);
    }
}

/**
 * @param {{ id: number, image: string, work: () => Doing }[]} here
 * @param {{ id: number, image: string,
 *     work: () => Promise<{ processes: ProcessWork[] } | null> }[]} across
 * @param {number} [limit]  ms a process across a link is waited for: it answers between two of
 *     its slices, so one at the end of a long one answers late; without it, as late as it does
 * @returns {Promise<{ processes: ProcessWork[] }>}
 */
export async function workOfAll(here, across, limit){
    const pacesLimit = Math.min(limit ?? PACES_MS, PACES_MS);
    const own = here.map(async({ id, image, work })=>{
        try
        {
            const { paces, ...did } = work();
            return { id, image, ...did, paces: await inTime(paces, pacesLimit, null) };
        }
        catch (e){
            return { id, image, why: String(/** @type {any} */ (e)?.message ?? e) };
        }
    });
    const others = across.map(async({ id, image, work })=>{
        const said = await inTime(work().catch(e=>String(e?.message ?? e)), limit,
            `it did not answer in ${limit} ms`);
        return said !== null && typeof said === 'object' ? said.processes
            : [{ id, image, why: said ?? 'the process is only starting' }];
    });
    return { processes: (await Promise.all([...own, ...others])).flat() };
}
