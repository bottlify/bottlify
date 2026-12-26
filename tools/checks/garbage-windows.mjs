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
import { heapSites, nodeSites, sampledAs } from '../lib/heap-sites.mjs';
import { INTERVAL, KNOWN_WORDS, WINDOWS, seesWhatItMade } from './check-garbage.mjs';

/** The length of a window, of a run not asked for longer ones. */
const WINDOW_MS = 600;
/** Objects made on purpose in each. */
const KNOWN = 4096;
const sleep = (/** @type {number} */ ms)=>new Promise(done=>setTimeout(done, ms));

/** What is no thread of the engine's: the fake GPU, the programs' fixtures, the audio thread's
 * bundler, and the scene itself. */
const NOT_OURS = /\/fake-device[^/]*\.js$|\/tools\/(checks|fixtures|lib)\/|\/node_modules\/esbuild\//;

/** @typedef {import('../lib/garbage-scene.mjs').Mark} Mark */
/** Where a program is as its first window opens: at work in code the translator made, or what is
 * weighed is the interpreter. @param {Mark} mark */
function translated(mark){
    if (mark.ended === '' && mark.regions === 0)
    {
        throw new Error('not measured: the translator had made no region of the program');
    }
    return mark;
}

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
        const from = translated(await mark());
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
            const { objects, sizes } = ofKnown(sampled.filter(({ kind })=>kind === 'engine')
                .map(({ profile })=>profile), word);
            if (!seesWhatItMade(objects, KNOWN))
            {
                throw new Error(`not measured: ${KNOWN} objects made on purpose read as`
                    + ` ${objects}; sampled under their maker's name: ${sizes}`);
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

/** @typedef {{ asked: number, slept: number, rings: number }} Sleeps  of them on a ring's bell */

/**
 * The same windows with nothing sampled: how often each thread asked to sleep on its event loop
 * and did, and the records sent to the graphics worker meanwhile.
 *
 * @param {{ mark: () => Mark | Promise<Mark>, counts: () => Record<string, Sleeps> }} run
 * @param {{ longer: number }} how
 * @returns {Promise<{ steps: number, records: number, threads: Record<string, Sleeps> }[]>}
 */
export async function sleepWindows({ mark, counts }, { longer }){
    const windows = [];
    for (let window = 0; window < WINDOWS; window++)
    {
        const [from, before] = [translated(await mark()), counts()];
        await sleep(WINDOW_MS * longer);
        const [after, to] = [counts(), await mark()];
        const steps = to.steps - from.steps;
        if (to.ended !== '' || !(steps > 0))
        {
            throw new Error(`not measured: ${to.ended || `${steps} steps`}`);
        }
        windows.push({ steps, records: to.records - from.records,
            threads: Object.fromEntries(Object.entries(after).map(([thread, now])=>{
                const was = before[thread] ?? { asked: 0, slept: 0, rings: 0 };
                return [thread, { asked: now.asked - was.asked, slept: now.slept - was.slept,
                    rings: now.rings - was.rings }];
            })) });
    }
    return windows;
}

/**
 * How many of the objects made on purpose the samples stand for, and every sample under their
 * maker's name by its size. Counted, not weighed: until their maker is optimised each has a
 * memento of two words after it, and V8's own work that falls into the maker's run - code it
 * finishes compiling, tens of KB - is booked to it too.
 * @param {any[]} profiles @param {number} word
 */
export function ofKnown(profiles, word){
    const standFor = new Map([KNOWN_WORDS, KNOWN_WORDS + 2].map(words=>
        [sampledAs(words * word, INTERVAL), sampledAs(words * word, INTERVAL) / (words * word)]));
    let objects = 0;
    /** @type {Map<number, number>} */
    const by = new Map();
    for (const profile of profiles)
    {
        const at = nodeSites(profile);
        for (const { nodeId, size } of profile.samples)
        {
            if (/^knownGarbage .*garbage-scene\.mjs:/.test(at.get(nodeId)?.site ?? ''))
            {
                objects += standFor.get(size) ?? 0;
                by.set(size, (by.get(size) ?? 0) + 1);
            }
        }
    }
    return { objects, sizes: [...by].sort((a, b)=>b[0] * b[1] - a[0] * a[1]).slice(0, 6)
        .map(([size, count])=>`${count} of ${size} bytes`).join(', ') || 'none' };
}

/** What a run is asked for: `<scenario> objects|numbers|sleeps [times longer]`.
 * @param {string[]} args */
export function orders([name, what, longer = '1']){
    if (!ENDLESS[name] || !['objects', 'numbers', 'sleeps'].includes(what)
        || !(Number(longer) >= 1))
    {
        throw new Error(`a run is ${Object.keys(ENDLESS).join('|')} objects|numbers|sleeps`
            + ' [times longer]');
    }
    return { name, what: /** @type {'objects' | 'numbers' | 'sleeps'} */ (what), longer: Number(longer) };
}
