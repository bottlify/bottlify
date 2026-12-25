/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Emitting and encoding one region, with no memory of the machine: the work
 * the runtime can hand to a translation worker.
 *
 * The emitter is pure over a formed region, the layout, the host's features
 * and the options, so the same function runs inline in the runtime and in
 * the worker of `translator.worker.js` -- one implementation, so the two
 * cannot disagree. The result is everything `packRegion` and the runtime's
 * publication need: the module bytes, the labels and their starts, the cut
 * labels, the x87 top, the retired count, and what the emitter left out
 * (folded into the run's refusal maps by the caller), all data a structured
 * clone carries.
 */

import { digestOfText } from '../hash.js';
import { emitRegion, finishModule, prepareModule } from '../emit/region.js';
import { DecodeWorkspace } from '../decode/decoder.js';
import { formRegion, formShared, formationOf, formedWith } from '../region.js';
import { moduleBuilder } from '../wasm/encoder.js';
import { RowWriter } from './batch-rows.js';
import { FIRST_CALL_BYTES, copiesOf } from './compiled-ahead.js';
import { createLiveBytes } from './live-bytes.js';
import { exportNameOf } from './record-words.js';
import { RECORD_ROOM, TRANSFER_CHECKS_VARIANT } from './cache.js';

/**
 * @typedef {Object} BuiltModule
 * @property {Uint8Array} module   every region of the batch, one function each
 * @property {import('./batch-rows.js').BatchRows} rows
 *     one per job, in order: a region the emitter failed on is left out of the module
 * @property {import('./compiled-ahead.js').Body[]} [bodies]  where it was emitted, its functions
 * @property {number} emitMs @property {number} encodeMs
 * @property {string} [digest]  `moduleDigest` of `module`, taken by a translation worker
 * @property {Uint8Array} [packed]  its record (`packRegion`) @property {Uint8Array} [framed] kept
 */

/**
 * `options`: what its functions were emitted under besides their regions, hashed (`optionsOf`);
 * `how`: of a relink, whence each job's function came: `taken`, or `emitted: ` and why.
 * @typedef {BuiltModule & { options: string, how?: string[] }} BuiltBatch
 */

/**
 * What a module's region functions read of the module besides their region: the
 * indices `prepareModule` hands out follow from these alone.
 *
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 * @param {{ simd: boolean, tailCalls: boolean, defaultNaNNegative?: boolean,
 *     armHost?: boolean }} features
 * @param {NonNullable<Parameters<typeof emitBatch>[3]>} options
 * @param {Set<string>} leaveOut
 */
function contextKey(layout, features, options, leaveOut){
    return JSON.stringify([layout.id ?? layout, ...toldOf([], features, options),
        [...leaveOut].sort(), ...options.watchWrites ? ['watchWrites'] : []])
        + (options.checkTransfers ? '/' + TRANSFER_CHECKS_VARIANT : '');
}

/** What of the features and the options the key says, one by one, into `told`.
 * @param {unknown[]} told @param {Parameters<typeof contextKey>[1]} features
 * @param {Parameters<typeof contextKey>[2]} options */
function toldOf(told, features, options){
    let at = 0;
    told[at++] = features.simd;
    told[at++] = features.tailCalls;
    told[at++] = features.defaultNaNNegative === true;
    told[at++] = features.armHost === true;
    told[at++] = options.hash === true;
    told[at++] = options.memory?.shared === true;
    told[at++] = options.memory?.maxPages;
    told[at++] = options.trapPort ?? null;
    told[at++] = options.countTransfers === true;
    told[at++] = options.blockProfile === true;
    told[at++] = options.wide === true;
    told[at++] = options.narrow === true;
    told[at++] = options.precise === true;
    told[at++] = options.place === true;
    told[at++] = options.profileCalls === true;
    told[at++] = options.atomic === true;
    told[at++] = options.resume === true;
    told[at++] = options.callReturn === true;
    told[at++] = options.looseStacks === true;
    told[at++] = options.checkReads === true;
    told[at++] = options.flat === true;
    told[at++] = options.expansion != null;
    told[at] = options.crossTailCalls !== false;
    return told;
}

/** What the last key was made of, and the hash of it: a run's batches differ in it a few times. */
const LAST = {
    /** @type {unknown[]} */
    told: [],
    /** @type {string | undefined} */
    layout: undefined,
    /** @type {string[]} */
    leftOut: [],
    watched: false,
    checked: false,
    hash: '',
};
/** @type {unknown[]} */
const NOW = [];

/** The hash of `contextKey`, made where it differs from the last.
 * @param {Parameters<typeof contextKey>[0]} layout
 * @param {Parameters<typeof contextKey>[1]} features
 * @param {Parameters<typeof contextKey>[2]} options @param {Set<string>} leaveOut */
function optionsOf(layout, features, options, leaveOut){
    toldOf(NOW, features, options);
    const watched = Boolean(options.watchWrites);
    const checked = Boolean(options.checkTransfers);
    let same = layout.id !== undefined && layout.id === LAST.layout && watched === LAST.watched
        && checked === LAST.checked && leaveOut.size === LAST.leftOut.length;
    for (let k = 0; same && k < NOW.length; k++)
    {
        same = NOW[k] === LAST.told[k];
    }
    for (let k = 0; same && k < LAST.leftOut.length; k++)
    {
        same = leaveOut.has(LAST.leftOut[k]);
    }
    if (!same)
    {
        LAST.hash = digestOfText(contextKey(layout, features, options, leaveOut));
        LAST.told = NOW.slice();
        LAST.layout = layout.id;
        LAST.leftOut = [...leaveOut];
        LAST.watched = watched;
        LAST.checked = checked;
    }
    return LAST.hash;
}

/**
 * Many regions in one module, one function each: a call from one region into
 * another of the same module is a call within one compiled module, and V8's
 * cost of a tail call into another module's function grows with how many
 * modules there are -- 2000 regions a module each ran a chain of calls at
 * 219 ns a call where one module of them ran it at 6.
 *
 * @param {({ region: import('../region.js').Region, entryTop: number, checked?: boolean,
 *     frameFallback?: number, ownWindows?: boolean,
 *     copies?: boolean, precision?: import('../emit/region.js').X87Precision,
 *     floats?: boolean } | null)[]} jobs  null for changed bytes;
 *     checked: an x87 region whose entries test nothing of the stack's shape;
 *     copies: the blocks inside a structured region's loops are entered through copies of
 *     them, where without they have no entry; precision: the precision control its x87 is
 *     compiled for, the options' wide and narrow when not given; floats: compiled for
 *     single, its arithmetic on floats (`emitRegion`)
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 * @param {{ simd: boolean, tailCalls: boolean, defaultNaNNegative?: boolean,
 *     armHost?: boolean }} features
 * @param {{ hash?: boolean, trapPort?: number, countTransfers?: boolean,
 *     blockProfile?: boolean, checkTransfers?: boolean, timings?: boolean, place?: boolean,
 *     leaveOut?: Set<string> | string[], wide?: boolean, narrow?: boolean,
 *     precise?: boolean, profileCalls?: boolean, resume?: boolean,
 *     atomic?: boolean,
 *     callReturn?: boolean, crossTailCalls?: boolean, firstCallBytes?: number,
 *     looseStacks?: boolean, checkReads?: boolean, flat?: boolean, watchWrites?: boolean,
 *     memory?: { shared?: boolean, maxPages?: number },
 *     expansion?: import('../emit/region.js').ExpansionNote | null,
 *     progress?: (index: number) => void, room?: (length: number) => Uint8Array }}
 *     [options]
 *     room: gives the module its buffers (`batch-rooms.js`), its own without it;
 *     progress: told the index of each job as its emitting begins (and, of a relink's, its
 *     forming before that): a worker's sign of life to its runtime, and the job it is on;
 *     timings: `emitMs` and `encodeMs` are measured (the runtime's `timings`), else 0;
 *     precise: nothing relaxed (the runtime's `precise`); place: job i's function goes at
 *     the module's range of the table plus i, a transfer into the range a direct tail call
 *     and one out of it counted (`finishModule`); resume: a miss of the hash runs the
 *     interpreter tier in wasm (`prepareModule`); memory: how the modules import the
 *     memory, shared for a shared one
 * @returns {BuiltBatch}
 */
export function emitBatch(jobs, layout, features, options = {}){
    return emitJobs(jobs, layout, features, options);
}

/** @typedef {NonNullable<Parameters<typeof emitBatch>[0][number]>} EmitJob */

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

/** A module that says nothing of its memory. */
const NO_MEMORY = Object.freeze({});
/** Nothing left out of a module. @type {Set<string>} */
const NOTHING = new Set();

/**
 * One batch being emitted: what it is told of a module and of each region in records of its own,
 * written over by the next batch.
 */
class BatchWriter {
    rows = new RowWriter();
    /** What `prepareModule` is told. @type {NonNullable<Parameters<typeof prepareModule>[4]>} */
    module = {};
    /** What `emitRegion` is told. @type {NonNullable<Parameters<typeof emitRegion>[2]>} */
    region = {};
    /** Each job's function, for the dispatcher, a list by how many jobs there are.
     * @type {((number | null)[] | undefined)[]} */
    lists = [];

    /** @param {number} count @returns {(number | null)[]} */
    functionsOf(count){
        return (this.lists[count] ??= new Array(count)).fill(null);
    }

    /** @param {NonNullable<Parameters<typeof emitBatch>[3]>} options @param {number} count
     * @param {Set<string>} leaveOut */
    moduleOf(options, count, leaveOut){
        const { module } = this;
        module.hash = options.hash === true;
        module.checkTransfers = options.checkTransfers === true;
        module.countTransfers = options.countTransfers === true;
        module.blockProfile = options.blockProfile === true;
        module.wide = options.wide === true;
        module.narrow = options.narrow === true;
        module.precise = options.precise === true;
        module.atomic = options.atomic === true;
        module.place = options.place === true ? count : 0;
        module.profileCalls = options.profileCalls === true;
        module.resume = options.resume === true;
        module.callReturn = options.callReturn === true;
        module.looseStacks = options.looseStacks === true;
        module.checkReads = options.checkReads === true;
        module.watchWrites = options.watchWrites === true;
        module.flat = options.flat === true;
        module.crossTailCalls = options.crossTailCalls !== false;
        module.leaveOut = leaveOut;
        module.expansion = options.expansion ?? null;
        module.trapPort = options.trapPort;
        return module;
    }

    /** @param {EmitJob | RelinkJob} job */
    regionOf(job){
        const { region } = this;
        region.entryTop = job.entryTop;
        region.checked = job.checked === true;
        region.copies = job.copies === true;
        region.precision = job.precision;
        region.floats = job.floats === true;
        region.frameFallback = job.frameFallback || 0;
        region.ownWindows = job.ownWindows === true;
        return region;
    }
}

/** Those not writing a batch now: a relink nested in another has its own.
 * @type {BatchWriter[]} */
const idleWriters = [];

/** @param {string[] | undefined} how @param {number} index @param {string} what */
function say(how, index, what){
    if (how !== undefined)
    {
        how[index] = what;
    }
}

/**
 * Emits one job's function into the module, or says in the rows why not.
 * @param {number} index @param {EmitJob | RelinkJob | null} job @param {BatchWriter} writer
 * @param {ReturnType<typeof prepareModule>} context @param {string} under
 * @param {NonNullable<Parameters<typeof emitBatch>[3]>} options
 * @param {(number | null)[]} functions @param {import('./compiled-ahead.js').Body[]} bodies
 * @param {string[] | undefined} how @param {Replay | undefined} replay
 */
function emitJob(index, job, writer, context, under, options, functions, bodies, how, replay){
    const { rows } = writer;
    const { m } = context;
    if (job === null)
    {
        say(how, index, 'emitted: changed');
        rows.failed(index, 'changed');
        return;
    }
    const { entry, hash } = 'region' in job ? job.region : job;
    try
    {
        const found = replay?.take?.(index, under, m);
        let functionIndex;
        let copiesIndex = -1;
        if (typeof found === 'object')
        {
            functionIndex = found.index;
            copiesIndex = found.copies;
            rows.taken(index, found.words);
            say(how, index, 'taken');
        }
        else
        {
            const region = 'region' in job ? job.region : replay?.form(index);
            if (!region || region.hash !== hash)
            {
                say(how, index, 'emitted: changed');
                rows.failed(index, 'changed');
                return;
            }
            if (how !== undefined)
            {
                how[index] = `emitted: ${found}`;
            }
            // The emitter adds the function only once the region is written,
            // so a region it fails on leaves the module as it was.
            const translation = emitRegion(context, region, writer.regionOf(job));
            functionIndex = translation.functionIndex;
            copiesIndex = translation.copiesIndex;
            rows.emitted(index, translation);
        }
        const exportName = exportNameOf(index);
        m.exportFunction(exportName, functionIndex);
        functions[index] = functionIndex;
        // Named by its address, so a browser's CPU profile of the engine
        // says which regions the time went to; the names in the order of
        // the functions, the copies' first (`emitCopies`).
        bodies.push({ name: exportName, bytes: m.lengthOf(functionIndex) });
        if (copiesIndex >= 0)
        {
            m.nameRegion(copiesIndex, entry, true);
            // Its region calls it alone: exported to be compiled ahead of that, where that
            // is worth it (`compileFunctions`).
            const length = m.lengthOf(copiesIndex);
            const name = copiesOf(exportName);
            if (length >= (options.firstCallBytes ?? FIRST_CALL_BYTES))
            {
                m.exportFunction(name, copiesIndex);
            }
            bodies.push({ name, bytes: length });
        }
        m.nameRegion(functionIndex, entry, false);
    }
    catch (e){
        rows.failed(index, (e instanceof Error ? e.message : String(e)).slice(0, 160));
    }
}

/** How a relink forms its regions one at a time, and takes those stored.
 * @typedef {{ form: (index: number) => import('../region.js').Region,
 *     take?: (index: number, options: string, m: import('../wasm/encoder.js').ModuleBuilder)
 *         => import('./stored-functions.js').TakenFunction | string,
 *     again?: () => void }} Replay  `again`: another job begins */

/**
 * A relink forms one miss at a time so only one region needs to fit.
 * @param {readonly (EmitJob | RelinkJob | null)[]} jobs
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 * @param {Parameters<typeof emitBatch>[2]} features
 * @param {NonNullable<Parameters<typeof emitBatch>[3]>} options
 * @param {Replay} [replay]
 * @returns {BuiltBatch} */
function emitJobs(jobs, layout, features, options, replay = undefined){
    const timed = import.meta.BOTTLIFY_DIAGNOSTICS !== false && options.timings === true;
    const count = jobs.length;
    const leaveOut = options.leaveOut === undefined ? NOTHING
        : options.leaveOut instanceof Set ? options.leaveOut : new Set(options.leaveOut);
    const writer = idleWriters.pop() ?? new BatchWriter();
    const m = moduleBuilder(options.room);
    const context = prepareModule(m, layout, features, options.memory ?? NO_MEMORY,
        writer.moduleOf(options, count, leaveOut));
    const emitAt = timed ? performance.now() : 0;
    const under = optionsOf(layout, features, options, leaveOut);
    /** @type {string[] | undefined} */
    const how = replay?.take && new Array(count).fill('emitted: failed');
    const functions = writer.functionsOf(count);
    writer.rows.begin(count);
    /** @type {import('./compiled-ahead.js').Body[]} */
    const bodies = [];
    for (let index = 0; index < count; index++)
    {
        options.progress?.(index);
        replay?.again?.();
        emitJob(index, jobs[index], writer, context, under, options, functions, bodies, how,
            replay);
    }
    finishModule(context, functions);
    const encodedAt = timed ? performance.now() : 0;
    // Room before the bytes for the record the store keeps them as (`packRegion`).
    const module = m.toBytes(RECORD_ROOM);
    m.done();
    const rows = writer.rows.end();
    idleWriters.push(writer);
    const encodeMs = timed ? performance.now() - encodedAt : 0;
    const built = { module, rows, bodies, emitMs: encodedAt - emitAt, encodeMs, options: under };
    return how === undefined ? built : { ...built, how };
}

/**
 * The pages a relink forms over, read in place: the guest's memory (a
 * SharedArrayBuffer when it went to a worker, so it is shared, not cloned),
 * its live frame table and flags, and which pages the regions may read. A page
 * the guest writes while they are formed fails the region's hash, or drops
 * the region itself before the relink is applied (`relinkOne`).
 *
 * @typedef {ReturnType<typeof relinkPages>} RelinkPages
 */

/**
 * The emitter works with offsets relative to the process or executor. Only
 * the runtime has the absolute locations needed to read the original bytes.
 * @param {ArrayBufferLike} buffer
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 * @param {number[]} pages
 */
export function relinkPages(buffer, layout, pages){
    const { tables, mmu, pageFlags, entryBytes, ramBase, codeBase = 0 } = layout;
    return { buffer, tables, mmu, pageFlags, entryBytes, ramBase, codeBase, pages };
}

/**
 * @typedef {{entry: number, entryTop: number, hash: string, checked?: boolean,
 *     frameFallback?: number, ownWindows?: boolean, copies?: boolean,
 *     precision?: import('../emit/region.js').X87Precision, floats?: boolean,
 *     targets?: [number, number[]][], stops?: number[], bases?: [number, number][],
 *     formable?: number[]}} RelinkJob
 */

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

/** A nested relink must leave the outer job's instructions intact.
 * @type {{workspace: DecodeWorkspace, chunks: Int16Array[]}[]} */
const idleDecoders = [];

/**
 * A relink gathers running regions into one module. Each job keeps its own
 * allowed pages: another job's may let it follow a branch into a stub page.
 * A region that forms with another hash is answered `changed` and keeps its function.
 *
 * @param {{ jobs: RelinkJob[],
 *     pages?: [number, Uint8Array][], ram?: RelinkPages, formable?: number[],
 *     form: { maxBlocks: number, leafCalls?: boolean,
 *         helpers?: boolean | readonly import('../helpers.js').RuntimeHelper[] },
 *     from?: (import('./stored-functions.js').StoredAt | undefined)[] }} relink
 *     `pages` copies of every page forming read, or `ram` those pages where they lie,
 *     `formable` the ones a job without its own may span (all of the given when absent),
 *     `from` where each running region's function is stored, a module's regions together
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 * @param {{ simd: boolean, tailCalls: boolean, defaultNaNNegative?: boolean,
 *     armHost?: boolean }} features
 * @param {Parameters<typeof emitBatch>[3]} [options]
 * @param {ReturnType<typeof import('./stored-functions.js').storedFunctions>} [stored]
 *     the functions of the regions `from` names, taken rather than emitted
 * @param {FormedOver} [over]  what the jobs were formed over just now on this thread
 * @returns {BuiltBatch}
 */
export function relinkBatch({ jobs, pages, ram, form, formable, from }, layout, features,
    options = {}, stored = undefined, over = undefined)
{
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
    try
    {
        return emitJobs(jobs, layout, features, options, { form: formAt, again: live?.again,
            ...from ? { take: (index, under, m)=>(stored === undefined ? 'no store to read'
                : stored.take(from[index], jobs[index], under, m)) } : {} });
    }
    finally
    {
        stored?.release();
        idleDecoders.push(decoder);
    }
}
