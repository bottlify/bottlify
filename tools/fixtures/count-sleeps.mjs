/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Loaded ahead of everything on each thread of a node run (`--import`, which its workers take
 * over), counts the thread's `Atomics.waitAsync`: those asked, and those that slept. In a pass
 * of its own: what a wait makes is booked to the function that called it, the counter here.
 */

import { basename } from 'node:path';
import { getEnvironmentData, isMainThread, setEnvironmentData, threadName }
    from 'node:worker_threads';
import { MAIN, kindOf } from '../lib/thread-kinds.mjs';

const KINDS = ['engine', 'executor', 'graphics', 'translator', 'another'];
const SHARED = 'bottlify: sleeps';

if (isMainThread)
{
    setEnvironmentData(SHARED, new SharedArrayBuffer(KINDS.length * 8));
}
const counts = new Int32Array(/** @type {SharedArrayBuffer} */ (
    /** @type {unknown} */ (getEnvironmentData(SHARED))));
/** One opened with no name is known by its script. */
const kind = kindOf(isMainThread ? MAIN
    : /^(WorkerThread)?$/.test(threadName ?? '') ? basename(process.argv[1] ?? '') : threadName ?? '');
const at = 2 * (KINDS.includes(kind) ? KINDS.indexOf(kind) : KINDS.length - 1);
const { waitAsync } = /** @type {any} */ (Atomics);
/** @type {any} */ (Atomics).waitAsync = (/** @type {any[]} */ ...given)=>{
    const waited = waitAsync.apply(Atomics, given);
    Atomics.add(counts, at, 1);
    Atomics.add(counts, at + 1, waited.async ? 1 : 0);
    return waited;
};

/**
 * The counts now, of each kind of thread that has asked.
 * @returns {Record<string, { asked: number, slept: number }>}
 */
export const sleepsNow = ()=>Object.fromEntries(KINDS.flatMap((name, i)=>{
    const asked = Atomics.load(counts, 2 * i);
    return asked > 0 ? [[name, { asked, slept: Atomics.load(counts, 2 * i + 1) }]] : [];
}));
