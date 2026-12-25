/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The windows of a garbage run, whoever holds the samplers: node's inspector over its workers
 * (`garbage-run.mjs`) or a browser's protocol over a page's (`garbage-page.mjs`).
 */

import { ENDLESS } from '../lib/endless-programs.mjs';
import { heapSites } from '../lib/heap-sites.mjs';
import { INTERVAL, WINDOWS, seesWhatItMade } from './check-garbage.mjs';

/** The length of a window, of a run not asked for longer ones. */
const WINDOW_MS = 600;
/** Objects made on purpose in each. */
const KNOWN = 4096;
const sleep = (/** @type {number} */ ms)=>new Promise(done=>setTimeout(done, ms));

/** What is no thread of the engine's: the fake GPU, the programs' fixtures, the audio thread's
 * bundler, and the scene itself. */
const NOT_OURS = /\/fake-device(\.fixture)?\.js$|\/tools\/(checks|fixtures|lib)\/|\/node_modules\/esbuild\//;

/** @typedef {import('../lib/garbage-scene.mjs').Mark} Mark */
/** @typedef {{ kind: string, profile: any }} Sampled  a thread by what it does */

/**
 * @param {{ mark: () => Mark | Promise<Mark>, known: (count: number) => any,
 *     begin: () => Promise<void>,
 *     end: () => Promise<Sampled[]>, word: number }} run  `word`: bytes of a word of V8's
 * @param {{ what: 'objects' | 'numbers', longer: number }} how
 * @returns {Promise<Record<string, import('./check-garbage.mjs').Window[]>>}  by thread
 */
export async function measureWindows({ mark, known, begin, end, word }, { what, longer }){
    /** @type {Record<string, any[]>} */
    const threads = {};
    for (let window = 0; window < WINDOWS; window++)
    {
        // Counted outside the window: a layer's figures ask the workers for theirs, which make
        // them. The step's rate over the longer time is the window's.
        const from = await mark();
        await sleep(50);
        await begin();
        const opened = performance.now();
        await known(KNOWN);
        await sleep(WINDOW_MS * longer);
        const ms = performance.now() - opened;
        const sampled = await end().catch(async error=>{
            // The threads end with the program: why it did says more than that they have.
            const { ended } = await mark();
            throw ended === '' ? error : new Error(`not measured: ${ended}`, { cause: error });
        });
        const to = await mark();
        const share = ms / (to.at - from.at);
        const steps = (to.steps - from.steps) * share;
        if (to.ended !== '' || !(steps > 0))
        {
            throw new Error(`not measured: ${to.ended || `${steps} steps in ${ms} ms`}`);
        }
        if (what === 'objects')
        {
            const seen = sampled.filter(({ kind })=>kind === 'engine')
                .flatMap(({ profile })=>heapSites(profile, { interval: INTERVAL }).sites)
                .filter(({ site })=>/^knownGarbage .*garbage-scene\.mjs:/.test(site))
                .reduce((sum, { bytes })=>sum + bytes, 0);
            if (!seesWhatItMade(seen, KNOWN, word))
            {
                throw new Error(`not measured: ${KNOWN} objects made on purpose read as`
                    + ` ${seen} bytes of their maker's`);
            }
        }
        /** @type {Record<string, any[]>} */
        const sites = {};
        for (const { kind, profile } of sampled)
        {
            const found = heapSites(profile, { interval: INTERVAL, host: false,
                without: NOT_OURS });
            (sites[kind] ??= []).push(...found.sites.map(one=>{
                const numbers = one.numbers ?? 0;
                const bytes = what === 'numbers' ? numbers : one.bytes - numbers;
                return { site: one.site, bytes, samples: one.samples * bytes / one.bytes };
            }).filter(one=>one.bytes > 0));
        }
        for (const [thread, made] of Object.entries(sites))
        {
            (threads[thread] ??= []).push({ steps, sites: made, ...thread === 'engine'
                ? { waits: (to.waits - from.waits) * share / steps } : {} });
        }
    }
    return threads;
}

/** What a run is asked for: `<scenario> objects|numbers [times longer]`. @param {string[]} args */
export function orders([name, what, longer = '1']){
    if (!ENDLESS[name] || (what !== 'objects' && what !== 'numbers') || !(Number(longer) >= 1))
    {
        throw new Error(`a run is ${Object.keys(ENDLESS).join('|')} objects|numbers`
            + ' [times longer]');
    }
    return { name, what: /** @type {'objects' | 'numbers'} */ (what), longer: Number(longer) };
}
