/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * relink-forming - the forming in JavaScript of a relink's regions, as each job says it was formed
 * (`relinkJob`, `relinkBatchBy`): over copies of their pages, or where they lie in the guest's
 * memory.
 */

import { DecodeWorkspace } from '../decode/decoder.js';
import { formRegion, formShared, formationOf, formedWith } from '../region.js';
import { createLiveBytes } from './live-bytes.js';

/** @typedef {import('./emit-jobs.js').RelinkPages} RelinkPages */
/** @typedef {import('./emit-jobs.js').RelinkJob} RelinkJob */

/**
 * @param {Pick<import('../region.js').Region,
 *     'entry' | 'hash' | 'stops' | 'bases'>
 *     & { formable?: Iterable<number>, pages?: Iterable<number> }} region
 * @param {{entryTop: number, checked?: boolean, copies?: boolean,
 *     targets?: [number, number[]][]}} one
 * @param {Pick<RelinkJob, 'precision' | 'floats' | 'frameFallback' | 'ownWindows'>} precision
 * @returns {RelinkJob}
 */
export function relinkJob(region, one, precision){
    return { entry: region.entry, entryTop: one.entryTop, hash: region.hash,
        checked: one.checked === true, copies: one.copies === true, ...precision,
        ...formationOf(region, one.targets), formable: [...region.formable ?? region.pages ?? []] };
}

/**
 * What a translator read and found forming a batch's regions, for forming them once more as it
 * emits them: their bytes as first observed, their callees that are leaves, and the entries
 * formed with no part in those (`alone`).
 * @typedef {{ live: ReturnType<typeof createLiveBytes>, shared: ReturnType<typeof formShared>,
 *     alone: Set<number> }} FormedOver
 */

/** Whether two lists hold the same numbers in the same order, or neither is given.
 * @param {number[] | undefined} one @param {number[] | undefined} other */
function sameNumbers(one, other){
    if (one === other)
    {
        return true;
    }
    if (one === undefined || other === undefined || one.length !== other.length)
    {
        return false;
    }
    for (let k = 0; k < one.length; k++)
    {
        if (one[k] !== other[k])
        {
            return false;
        }
    }
    return true;
}

/** A nested relink must leave the outer job's instructions intact.
 * @type {{workspace: DecodeWorkspace, chunks: Int16Array[]}[]} */
const idleDecoders = [];

/**
 * @param {Pick<Parameters<typeof import('./emit-jobs.js').relinkBatchBy>[1],
 *     'jobs' | 'pages' | 'ram' | 'form' | 'formable'>} relink
 * @param {FormedOver} [over]  what the jobs were formed over just now on this thread
 */
export function relinkForming({ jobs, pages, ram, form, formable }, over = undefined){
    // The pages formed over: copies of them by page, or their numbers, read
    // where they lie in the guest's memory (`RelinkPages`).
    const byPage = ram === undefined ? new Map(pages) : null;
    const given = byPage ?? new Set(/** @type {RelinkPages} */ (ram).pages);
    // The pages a region may be formed over: its own, else the batch's, else the given.
    const batchFormable = formable === undefined ? given : new Set(formable);
    const decoder = idleDecoders.pop() ?? { workspace: new DecodeWorkspace(), chunks: [] };
    const { workspace, chunks } = decoder;
    const live = ram === undefined ? null : over?.live ?? createLiveBytes(ram, given, chunks);
    // A writer could change a byte between its decoding and its hash. On shared memory both
    // are given the first value observed.
    const stable = live !== null && typeof SharedArrayBuffer !== 'undefined'
        && /** @type {RelinkPages} */ (ram).buffer instanceof SharedArrayBuffer
        ? live.stable : null;
    // Of copied pages the one read last is kept: forming reads a region's bytes in runs.
    let lastPage = -1;
    /** @type {Uint8Array | undefined} */
    let lastBytes;
    /** @param {number} address */
    const copied = address=>{
        const page = address >>> 12;
        if (page !== lastPage)
        {
            lastPage = page;
            lastBytes = byPage?.get(page);
        }
        return lastBytes?.[address & 0xfff] ?? 0;
    };
    const read = live?.read ?? copied;
    // What forming found is shared between the regions told the same pages: a callee
    // looked at for one is the same callee for the other only where both may form on it.
    /** @type {Map<string, ReturnType<typeof formShared>>} */
    const sharedBy = new Map();
    /** The job's own pages it may form on, else the batch's; and what the last job shared. */
    /** @type {number[] | undefined} */
    let own;
    /** @type {ReturnType<typeof formShared> | undefined} */
    let lastShared;
    /** @type {Parameters<typeof formRegion>[2]} */
    const forming = { ...form, workspace, once: true,
        // The pages the region was formed over are the translatable ones: a page
        // it was refused at is not among them.
        translatable(address){
            const page = address >>> 12;
            return own === undefined ? batchFormable.has(page) : own.includes(page);
        } };
    /** @param {number} index */
    const formAt = index=>{
        const job = jobs[index];
        // A shared leaf must describe the very same reads. A new snapshot
        // for each job can see another thread's writes between jobs.
        if (over !== undefined)
        {
            // Of the bytes read then: what was found of their callees stands.
            lastShared = over.alone.has(job.entry) ? undefined : over.shared;
        }
        else if (stable !== null)
        {
            /** @type {NonNullable<typeof live>} */ (live).forget();
            lastShared = undefined;
        }
        else if (lastShared === undefined || !sameNumbers(own, job.formable))
        {
            const key = job.formable === undefined ? '*' : [...job.formable].sort((a, b)=>a - b)
                .join();
            lastShared = sharedBy.get(key) ?? formShared();
            sharedBy.set(key, lastShared);
        }
        own = job.formable;
        const { callTargets, stops, baseOf } = formedWith(job);
        forming.shared = lastShared;
        forming.callTargets = callTargets;
        forming.stops = stops;
        forming.baseOf = baseOf;
        return formRegion(stable ?? read, job.entry, forming);
    };
    return {
        form: formAt,
        /** The next job's turn: its bytes are observed anew. */
        begins: ()=>live?.again(),
        end: ()=>{ idleDecoders.push(decoder); },
    };
}
