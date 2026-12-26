/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * first-forming - what a batch of first formings (`first-batch.js`) asks of the forming in
 * JavaScript: a region at an address, and one formed again. A
 * translator that forms by the Rust alone has none of it.
 */

import { formRegion, formShared, instructionCount, releaseBlocks } from '../region.js';
import { basesBy } from '../region-told.js';
import { formAgain, formFirst } from './first-form.js';
import { createLiveBytes } from './live-bytes.js';
import { formBatchBy } from './first-batch.js';
import { summaryOf } from './summary.js';

/** @typedef {import('./first-batch.js').Batch} Batch */
/** @typedef {import('./first-batch.js').Request} Request */
/** @typedef {import('./first-batch.js').FirstJob} FirstJob */
/** @typedef {import('./first-batch.js').Missed} Missed */
/** @typedef {NonNullable<Parameters<typeof formRegion>[2]>} FormOptions */

/** The runs of bytes a batch observed: the next takes their room. @type {Int16Array[]} */
const RUNS = [];

/** Whether there is an instruction where a region is entered.
 * @param {import('../region.js').Region} region */
function startsWithCode({ entry, blocks }){
    for (let i = 0; i < blocks.length; i++)
    {
        if (blocks[i].start === entry)
        {
            return instructionCount(blocks[i]) > 0;
        }
    }
    return false;
}

/** One a thread, as the batch it forms for is: between batches it holds nothing of it (`end`). */
export class FirstForming {
    /** @type {Batch | null} */
    batch = null;
    /** @type {Request | null} */
    request = null;
    shared = formShared();
    /** @type {ReturnType<typeof createLiveBytes> | null} */
    live = null;
    /** @type {FormOptions} */
    options = {};

    /** @param {Batch} batch @param {Request} request */
    begin(batch, request){
        this.batch = batch;
        this.request = request;
        this.live = createLiveBytes(request.ram, null, RUNS);
        this.shared.clear();
        this.options = { ...request.form, records: false, once: true,
            translatable: batch.translatable };
        this.surroundings.seen = batch.marks === null ? null : batch.ran;
        this.surroundings.running = batch.running;
    }

    end(){
        this.batch = this.request = this.live = null;
        this.surroundings.running = null;
        this.options = {};
    }

    /** What the batch's jobs were formed over, and those formed with no part in what others share.
     * @param {Set<number>} alone @returns {import('./emit-jobs.js').FormedOver} */
    over(alone){
        return { live: /** @type {NonNullable<FirstForming['live']>} */ (this.live),
            shared: this.shared, alone };
    }

    /** @param {number} reg */
    registerNow = reg=>this.batch?.job?.registers?.[reg] ?? null;

    /** @param {Parameters<typeof import('../region-told.js').formedWith>[0]} told
     * @param {boolean} [first] */
    formed = (told, first = false)=>{
        const { options } = this;
        const { targets, bases } = told;
        options.shared = this.batch?.apart ? undefined : this.shared;
        options.callTargets = targets === undefined ? undefined : new Map(targets);
        options.stops = told.stops;
        options.ran = told.ran;
        options.baseOf = bases !== undefined ? basesBy(bases)
            : first && this.batch?.job?.registers !== undefined ? this.registerNow : undefined;
        return formRegion(/** @type {NonNullable<FirstForming['live']>} */ (this.live).stable,
            /** @type {Batch} */ (this.batch).entry,
            options);
    };

    /** @type {Parameters<typeof formFirst>[0]} */
    surroundings = { form: this.formed, seen: null, running: null };

    /** The region at the place being formed. */
    firstOf(){
        const { entryTop, seam } = /** @type {FirstJob} */ (
            /** @type {Batch} */ (this.batch).job);
        return formFirst(this.surroundings, entryTop, seam);
    }

    /** `keep` of a region the JavaScript formed, its blocks given back.
     * @param {number} index @param {import('../region.js').Region} region
     * @param {import('./summary.js').RegionSummary} summary @param {Missed} [missed] */
    keepFormed(index, region, summary, missed = undefined){
        /** @type {Batch} */ (this.batch).keep(index, region, /** @type {import('../page-set.js').PageSet} */ (region.reads),
            /** @type {import('../page-set.js').PageSet} */ (region.formable), summary, missed);
        releaseBlocks(region);
    }

    /** The region at the batch's place. @param {number} index  its job's */
    first(index){
        const batch = /** @type {Batch} */ (this.batch);
        const { entry, entryTop } = batch.all.items[index];
        const { stops, firsts } = batch;
        const { region, unrun, held: stopped } = this.firstOf();
        stops.unrun += unrun.length;
        stops.held += stopped.length;
        if (!startsWithCode(region))
        {
            firsts.push({ entry, entryTop, none: 'nothing' });
            releaseBlocks(region);
            return;
        }
        const summary = summaryOf(region, entryTop);
        batch.covers(entryTop, summary);
        this.keepFormed(index, region, summary);
    }

    /** The region there formed again. @param {number} index
     * @param {NonNullable<FirstJob['again']>} again */
    again(index, again){
        const batch = /** @type {Batch} */ (this.batch);
        const { entry, entryTop } = batch.all.items[index];
        const { region, missed } = formAgain(this.formed, again);
        if (region === null)
        {
            batch.firsts.push({ entry, entryTop, none: 'unformed', missed });
            return;
        }
        this.keepFormed(index, region, summaryOf(region, entryTop), missed);
        batch.held[2 * batch.made.length - 2] = 0;
    }
}

export const FORMING = new FirstForming();

/** `formBatchBy` with the forming in JavaScript.
 * @param {Request} request @param {(index: number) => void} [progress]
 * @returns {ReturnType<typeof formBatchBy>} */
export const formBatch = (request, progress = undefined)=>
    /** @type {any} */ (formBatchBy(FORMING, request, progress));
