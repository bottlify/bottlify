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
 *     roomMs: number, threads: [number, string, number][], calls: [string, number][] }} Did
 *     `at`: when it answered; `waiting`: addresses without a translation yet
 * @typedef {{ id: number, image: string } & (Did | { why: string })} ProcessWork
 *     `why`: what it did is not known, and the reason
 */

/**
 * @param {{ id: number, image: string, work: () => Did }[]} here
 * @param {{ id: number, image: string,
 *     work: () => Promise<{ processes: ProcessWork[] } | null> }[]} across
 * @param {number} [limit]  ms a process across a link is waited for: it answers between two of
 *     its slices, so one at the end of a long one answers late; without it, as late as it does
 * @returns {Promise<{ processes: ProcessWork[] }>}
 */
export async function workOfAll(here, across, limit){
    const told = here.map(({ id, image, work })=>{
        try
        {
            return { id, image, ...work() };
        }
        catch (e){
            return { id, image, why: String(/** @type {any} */ (e)?.message ?? e) };
        }
    });
    const others = await Promise.all(across.map(async({ id, image, work })=>{
        /** @type {ReturnType<typeof setTimeout> | undefined} */
        let timer;
        const late = limit === undefined ? [] : [new Promise(resolve=>{
            timer = setTimeout(()=>resolve(`it did not answer in ${limit} ms`), limit);
        })];
        const said = await Promise.race([work().catch(e=>String(e?.message ?? e)), ...late]);
        clearTimeout(timer);
        return said !== null && typeof said === 'object' ? said.processes
            : [{ id, image, why: said ?? 'the process is only starting' }];
    }));
    return { processes: [...told, ...others.flat()] };
}
