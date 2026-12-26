/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Loaded ahead of everything on each thread of a node run (`--import`, which its workers take
 * over), counts the thread's `Atomics.waitAsync`: those asked, those that slept, and of these the
 * ones on a ring of records' own bell. A word is told by who first sleeps on it. In a pass of its
 * own: what a wait makes is booked to the function that called it, the counter here.
 */

import { basename } from 'node:path';
import { getEnvironmentData, isMainThread, setEnvironmentData, threadName }
    from 'node:worker_threads';
import { MAIN, kindOf } from '../lib/thread-kinds.mjs';

const KINDS = ['engine', 'executor', 'graphics', 'translator', 'another'];
/** Asked, slept, slept on a ring's bell. */
const COUNTS = 3;
const SHARED = 'bottlify: sleeps';

if (isMainThread)
{
    setEnvironmentData(SHARED, new SharedArrayBuffer(KINDS.length * 4 * COUNTS));
}
const counts = new Int32Array(/** @type {SharedArrayBuffer} */ (
    /** @type {unknown} */ (getEnvironmentData(SHARED))));
/** One opened with no name is known by its script. */
const kind = kindOf(isMainThread ? MAIN
    : /^(WorkerThread)?$/.test(threadName ?? '') ? basename(process.argv[1] ?? '') : threadName ?? '');
const at = COUNTS * (KINDS.includes(kind) ? KINDS.indexOf(kind) : KINDS.length - 1);
const { waitAsync } = /** @type {any} */ (Atomics);
/** Whether a word is a ring's bell, by its byte in the shared memory. @type {Map<number, boolean>} */
const rings = new Map();
/** Cellar's `openRing`, whose every wait of a reader is in this file. */
const RING = /\/cellar[^/]*\/(?:src|dist)\/(?:[^/]*\/)*ring\.js/;
/** @type {any} */ (Atomics).waitAsync = (/** @type {any[]} */ ...given)=>{
    const waited = waitAsync.apply(Atomics, given);
    Atomics.add(counts, at, 1);
    if (waited.async)
    {
        const [words, index] = given;
        const word = words.byteOffset + words.BYTES_PER_ELEMENT * index;
        if (!rings.has(word))
        {
            rings.set(word, RING.test(new Error().stack ?? ''));
        }
        Atomics.add(counts, at + 1, 1);
        Atomics.add(counts, at + 2, rings.get(word) ? 1 : 0);
    }
    return waited;
};

/**
 * The counts now, of each kind of thread that has asked.
 * @returns {Record<string, { asked: number, slept: number, rings: number }>}
 */
export const sleepsNow = ()=>Object.fromEntries(KINDS.flatMap((name, i)=>{
    const [asked, slept, onRings] = [0, 1, 2].map(which=>
        Atomics.load(counts, COUNTS * i + which));
    return asked > 0 ? [[name, { asked, slept, rings: onRings }]] : [];
}));
