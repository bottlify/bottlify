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

import { emitRegion, finishModule, prepareModule } from '../emit/region.js';
import { formRegion, formShared, formationOf, formedWith } from '../region.js';
import { ModuleBuilder } from '../wasm/encoder.js';
import { readableFrameOffset } from './pages.js';
import { RECORD_ROOM } from './cache.js';

/**
 * @typedef {Object} BuiltRegion
 * @property {Uint8Array} module
 * @property {[number, number][]} labels
 * @property {number[]} cut
 * @property {number} entryTop
 * @property {number} instructions
 * @property {[string, number][]} unsupported
 * @property {[string, number][]} refusals
 * @property {[string, number][]} relaxedReads
 * @property {number} x87RelaxedReads
 * @property {number} emitMs       milliseconds the emitter took
 * @property {number} encodeMs     milliseconds `toBytes` took
 */

/**
 * @typedef {Object} BatchRegion  One region of a batch module.
 * @property {string} exportName   its function's export in the module
 * @property {[number, number][]} labels
 * @property {number[]} cut
 * @property {number[]} closed  the starts of the blocks inside its loops that have no entry
 *     (a structured region formed without copies)
 * @property {number} entryTop
 * @property {number} instructions
 * @property {[string, number][]} unsupported
 * @property {[string, number][]} refusals
 * @property {[string, number][]} relaxedReads  by opcode, the reads of a flag an instruction
 *     before them left undefined, outside `precise`
 * @property {number} x87RelaxedReads  x87 status-word reads that may see what a module that is
 *     not `precise` does not keep
 */

/**
 * @typedef {Object} BuiltBatch
 * @property {Uint8Array} module   every region of the batch, one function each
 * @property {({ ok: true, region: BatchRegion } | { ok: false, message: string })[]} results
 *     one per job, in order: a region the emitter failed on is left out of the module
 * @property {number} emitMs
 * @property {number} encodeMs
 * @property {string} [digest]  `moduleDigest` of `module`, taken by a translation worker
 * @property {Uint8Array} [packed]  and the store's record of `module` (`packRegion`)
 */

/**
 * @typedef {import('./kept.js').KeptFunction} KeptFunction
 */

/**
 * Region functions already emitted, kept by the module's context, the region's
 * entry and hash, and what its job asked of the emitter (`jobKey`); a hit must
 * also match the region's `shapeOf`. Kept in the run's cache every thread of
 * the run shares (`keptEmitCache`), and nowhere else.
 *
 * A region's function is a pure function of the formed region, the x87 top and
 * shape test it is compiled for, and the module it is emitted into - and a
 * module prepared with the same layout, features and options indexes its types,
 * imports, helpers and transfer function alike, whatever other regions it
 * holds. So a relink or a merge, which emits running regions again into a
 * bigger module, takes each one's function as it was emitted before: a merge
 * that gathers one more region into a module of hundreds otherwise emitted all
 * of them again. The region is still formed from the pages first, which is the
 * check that its bytes are what they were.
 *
 * @typedef {Object} EmitCache
 * @property {(signature: string) => string} context  what keys name a module's context by
 * @property {(key: string, shape: number[]) => KeptFunction | undefined} take
 * @property {<T>(key: string, shape: number[], consume: (kept: KeptFunction) => T)
 *     => T | undefined} withFunction  borrow the body for a synchronous call
 * @property {(key: string, shape: number[], kept: KeptFunction) => void} keep  `kept.body`
 *     is the module builder's, read during the call only
 * @property {number} hits  the functions this cache handed back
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
    return JSON.stringify([layout.id ?? layout, features.simd, features.tailCalls,
        features.defaultNaNNegative === true, features.armHost === true,
        options.hash === true,
        options.trapPort ?? null, options.countTransfers === true, options.blockProfile === true,
        options.wide === true, options.narrow === true,
        options.precise === true, options.place === true, options.profileCalls === true,
        options.atomic === true,
        options.resume === true, options.callReturn === true,
        options.linkedCalls !== false, options.looseStacks === true,
        options.checkReads === true, options.flat === true, options.expansion != null,
        options.crossTailCalls !== false, [...leaveOut].sort()]);
}

/** @type {Map<string, number>} */
const EXIT_CODES = new Map(['fallthrough', 'jump', 'jcc', 'loop', 'ret', 'indirect', 'call',
    'trap', 'hlt', 'refused', 'fault', 'cut'].map((kind, code)=>[kind, code]));

/** Why a call's callee stayed apart (`Apart`), as the number a shape keeps; 0 when none. */
const APART_CODES = new Map(['blocks', 'bytes', 'shape', 'nested', 'unpredicted', 'translated']
    .map((apart, code)=>[apart, code + 1]));

/**
 * Everything of a formed region the emitter reads that its bytes do not decide
 * -- its blocks' spans and exits, the bytes themselves being the hash's -- as
 * numbers, or null for an exit this does not know.
 *
 * @param {import('../region.js').Region} region
 * @returns {number[] | null}
 */
function shapeOf(region){
    /** @type {number[]} */
    const shape = [];
    for (const { start, end, exit } of region.blocks)
    {
        const code = EXIT_CODES.get(exit.kind);
        if (code === undefined)
        {
            return null;
        }
        shape.push(start, end, code, exit.next,
            (exit.backEdge ? 1 : 0) | (exit.predicted === true ? 2 : 0)
                | (APART_CODES.get(exit.apart ?? '') ?? 0) << 2, exit.targets.length,
            ...exit.targets);
        const table = exit.table;
        if (table === undefined)
        {
            shape.push(-1);
        }
        else
        {
            shape.push(table.index, table.address, table.entries.length, ...table.entries);
        }
    }
    return shape;
}

/**
 * What a job asks of the emitter besides its region -- the x87 top, the shape
 * test and whatever else a job carries -- every one of them part of the key; a
 * flag left out and one that is false ask the same.
 *
 * @param {Record<string, unknown>} job
 */
function jobKey(job){
    let key = '';
    for (const name of Object.keys(job).sort())
    {
        const value = job[name];
        if (name !== 'region' && value !== undefined && value !== false)
        {
            key += `${name}=${JSON.stringify(value)};`;
        }
    }
    return key;
}

/**
 * Many regions in one module, one function each: a call from one region into
 * another of the same module is a call within one compiled module, and V8's
 * cost of a tail call into another module's function grows with how many
 * modules there are -- 2000 regions a module each ran a chain of calls at
 * 219 ns a call where one module of them ran it at 6.
 *
 * @param {{ region: import('../region.js').Region, entryTop: number, checked?: boolean,
 *     frameFallback?: number, ownWindows?: boolean,
 *     copies?: boolean, precision?: import('../emit/region.js').X87Precision,
 *     floats?: boolean }[]} jobs  checked: an x87 region whose entries test nothing of the
 *     stack's shape; copies: the blocks inside a structured region's loops are entered
 *     through copies of them, where without they have no entry; precision: the precision
 *     control its x87 is compiled for, the options' wide and narrow when not given; floats:
 *     compiled for single, its arithmetic on floats (`emitRegion`)
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 * @param {{ simd: boolean, tailCalls: boolean, defaultNaNNegative?: boolean,
 *     armHost?: boolean }} features
 * @param {{ hash?: boolean, trapPort?: number, countTransfers?: boolean,
 *     blockProfile?: boolean, timings?: boolean, place?: boolean,
 *     leaveOut?: Set<string> | string[], wide?: boolean, narrow?: boolean,
 *     precise?: boolean, profileCalls?: boolean, resume?: boolean,
 *     atomic?: boolean,
 *     callReturn?: boolean, linkedCalls?: boolean, crossTailCalls?: boolean,
 *     looseStacks?: boolean, checkReads?: boolean, flat?: boolean,
 *     memory?: { shared?: boolean, maxPages?: number },
 *     expansion?: import('../emit/region.js').ExpansionNote | null,
 *     progress?: (index: number) => void }}
 *     [options]
 *     progress: told the index of each job as its emitting begins (and, of a relink's, its
 *     forming before that): a worker's sign of life to its runtime, and the job it is on;
 *     timings: `emitMs` and `encodeMs` are measured (the runtime's `timings`), else 0;
 *     precise: nothing relaxed (the runtime's `precise`); place: job i's function goes at
 *     the module's range of the table plus i, a transfer into the range a direct tail call
 *     and one out of it counted (`finishModule`); resume: a miss of the hash runs the
 *     interpreter tier in wasm (`prepareModule`); memory: how the modules import the
 *     memory, shared for a shared one
 * @param {EmitCache} [cache]  functions emitted before, taken again rather than emitted
 * @returns {BuiltBatch}
 */
export function emitBatch(jobs, layout, features, options = {}, cache = undefined){
    const clock = import.meta.BOTTLIFY_DIAGNOSTICS !== false && options.timings === true
        ? ()=>performance.now() : ()=>0;
    const leaveOut = options.leaveOut instanceof Set
        ? options.leaveOut
        : new Set(options.leaveOut ?? []);
    const m = new ModuleBuilder();
    const context = prepareModule(m, layout, features, options.memory ?? {}, {
        hash: options.hash === true,
        countTransfers: options.countTransfers === true,
        blockProfile: options.blockProfile === true,
        wide: options.wide === true,
        narrow: options.narrow === true,
        precise: options.precise === true,
        atomic: options.atomic === true,
        place: options.place === true ? jobs.length : 0,
        profileCalls: options.profileCalls === true,
        resume: options.resume === true,
        callReturn: options.callReturn === true,
        linkedCalls: options.linkedCalls !== false,
        looseStacks: options.looseStacks === true,
        checkReads: options.checkReads === true,
        flat: options.flat === true,
        crossTailCalls: options.crossTailCalls !== false,
        leaveOut,
        expansion: options.expansion ?? null,
        ...(options.trapPort === undefined ? {} : { trapPort: options.trapPort }),
    });
    const emitAt = clock();
    const prepared = cache === undefined ? ''
        : cache.context(contextKey(layout, features, options, leaveOut));
    /** Each job's function, for the dispatcher. @type {(number | null)[]} */
    const functions = jobs.map(()=>null);
    /** @param {KeptFunction} kept */
    const install = kept=>({
        index: m.function(kept.typeIndex, kept.locals, kept.body, { hints: kept.hints }),
        region: kept.region,
    });
    /** @type {BuiltBatch['results']} */
    const results = jobs.map((job, index)=>{
        options.progress?.(index);
        const { region, entryTop, checked, copies, precision, floats, ownWindows,
            frameFallback } = job;
        try
        {
            const shape = cache === undefined ? null : shapeOf(region);
            const key = shape === null ? ''
                : `${prepared}:${region.entry}:${region.hash}:${jobKey(job)}`;
            const kept = shape === null ? undefined : cache?.withFunction(key, shape, install);
            let functionIndex;
            let copiesIndex = -1;
            /** @type {Omit<BatchRegion, 'exportName'>} */
            let built;
            if (kept !== undefined)
            {
                functionIndex = kept.index;
                built = kept.region;
            }
            else
            {
                const { functions: made, types, globals, imports } = m;
                const before = [made.length, types.length, globals.length, imports.length];
                // The emitter adds the function only once the region is written,
                // so a region it fails on leaves the module as it was.
                const translation = emitRegion(context, region,
                    { entryTop, checked: checked === true, copies: copies === true,
                        ...(precision === undefined ? {} : { precision }),
                        ...(floats === true ? { floats } : {}),
                        ...(frameFallback ? { frameFallback } : {}),
                        ...(ownWindows === true ? { ownWindows } : {}) });
                functionIndex = translation.functionIndex;
                copiesIndex = translation.copiesIndex;
                built = {
                    labels: [...translation.labels],
                    cut: [...translation.cut],
                    closed: [...translation.closed],
                    entryTop: translation.entryTop,
                    instructions: translation.instructions,
                    unsupported: [...translation.unsupported],
                    refusals: [...translation.refusals],
                    relaxedReads: [...translation.relaxedReads],
                    x87RelaxedReads: translation.x87RelaxedReads,
                };
                // Kept only when the region added its one function and nothing
                // else to the module (a region with copies adds two): its body
                // then names no index of the module but those `prepareModule`
                // hands out alike in every module.
                if (cache !== undefined && shape !== null && made.length === before[0] + 1
                    && functionIndex === m.importedFunctions + before[0]
                    && types.length === before[1] && globals.length === before[2]
                    && imports.length === before[3])
                {
                    const { typeIndex, locals, hints } =
                        m.functions[functionIndex - m.importedFunctions];
                    cache.keep(key, shape, { typeIndex, locals,
                        body: m.bodyOf(functionIndex), hints, region: built });
                }
            }
            const exportName = `r${index}`;
            m.exportFunction(exportName, functionIndex);
            functions[index] = functionIndex;
            // Named by its address, so a browser's CPU profile of the engine
            // says which regions the time went to; the names in the order of
            // the functions, the copies' first (`emitCopies`).
            const named = `r${region.entry.toString(16).padStart(8, '0')}`;
            if (copiesIndex >= 0)
            {
                m.nameFunction(copiesIndex, `${named}-copies`);
            }
            m.nameFunction(functionIndex, named);
            return { ok: true, region: { exportName, ...built } };
        }
        catch (e){
            return { ok: false,
                message: (e instanceof Error ? e.message : String(e)).slice(0, 160) };
        }
    });
    finishModule(context, functions);
    const encodedAt = clock();
    // Room before the bytes for the record the store keeps them as (`packRegion`).
    const module = m.toBytes(RECORD_ROOM);
    return { module, results, emitMs: encodedAt - emitAt, encodeMs: clock() - encodedAt };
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
 *     'entry' | 'hash' | 'stops' | 'bases' | 'formable' | 'pages'>} region
 * @param {{entryTop: number, checked?: boolean, copies?: boolean,
 *     targets?: [number, number[]][]}} one
 * @param {Pick<RelinkJob, 'precision' | 'floats' | 'frameFallback' | 'ownWindows'>} precision
 * @returns {RelinkJob}
 */
export function relinkJob(region, one, precision){
    return { entry: region.entry, entryTop: one.entryTop, hash: region.hash,
        checked: one.checked === true, copies: one.copies === true, ...precision,
        ...formationOf(region, one.targets), formable: [...region.formable ?? region.pages] };
}

/**
 * Regions already running, formed again from a copy of their pages and emitted
 * into one module: the relink that gathers the regions of many small batch
 * modules into a few big ones. A region whose bytes no longer hash as they did
 * is answered as a failure (`changed`) and keeps the function it has. A job's
 * `targets` are the callees its indirect calls were predicted to (`callTargets`),
 * its `formable` the pages it was formed over: each region is formed again over
 * its own, as the runtime formed it. Told the pages of every region of the batch,
 * one beside a page of stubs (which holds only regions entered there) went on
 * into it, hashed otherwise and was answered `changed` -- its entry barren for
 * good, as its bytes were never written: CLR's hottest functions in a .NET game.
 *
 * @param {{ jobs: RelinkJob[],
 *     pages?: [number, Uint8Array][], ram?: RelinkPages, formable?: number[],
 *     form: { maxBlocks: number, leafCalls?: boolean,
 *         helpers?: boolean | readonly import('../helpers.js').RuntimeHelper[] } }} relink
 *     `pages` copies of every page forming read, or `ram` those pages where they lie,
 *     `formable` the ones a job without its own may span (all of the given when absent)
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 * @param {{ simd: boolean, tailCalls: boolean, defaultNaNNegative?: boolean,
 *     armHost?: boolean }} features
 * @param {Parameters<typeof emitBatch>[3]} [options]
 * @param {EmitCache} [cache]
 * @returns {BuiltBatch}
 */
export function relinkBatch({ jobs, pages, ram, form, formable }, layout, features, options = {},
    cache = undefined)
{
    // The pages formed over: copies of them by page, or their numbers, read
    // where they lie in the guest's memory (`RelinkPages`).
    const byPage = ram === undefined ? new Map(pages) : null;
    const given = byPage ?? new Set(/** @type {RelinkPages} */ (ram).pages);
    const memory = ram === undefined ? null : new Uint8Array(ram.buffer);
    // The pages a region may be formed over: its own, else the batch's, else the given.
    const batchFormable = formable === undefined ? given : new Set(formable);
    // The page read last, kept: forming reads a region's bytes in runs.
    let lastPage = -1;
    /** @type {Uint8Array | undefined} */
    let lastBytes;
    // Where the page read last starts in the guest's memory; -1 when it reads zeros.
    let lastAt = -1;
    /** @param {number} address */
    const read = address=>{
        const page = address >>> 12;
        if (page !== lastPage)
        {
            lastPage = page;
            if (memory === null || !ram)
            {
                lastBytes = /** @type {Map<number, Uint8Array>} */ (byPage).get(page);
            }
            else
            {
                // A page past the memory -- an import slot that names nowhere -- is zeros.
                const physical = given.has(page)
                    ? readableFrameOffset(memory, ram, ram.codeBase + page * 4096, 4096) : null;
                const at = physical === null ? -1 : ram.ramBase + physical;
                lastAt = at + 4096 <= memory.length ? at : -1;
            }
        }
        if (memory !== null)
        {
            return lastAt < 0 ? 0 : memory[lastAt + (address & 0xfff)];
        }
        return lastBytes?.[address & 0xfff] ?? 0;
    };
    // What forming found is shared between the regions told the same pages: a callee
    // looked at for one is the same callee for the other only where both may form on it.
    /** @type {Map<string, ReturnType<typeof formShared>>} */
    const sharedBy = new Map();
    const formed = jobs.map((job, index)=>{
        options.progress?.(index);
        const formablePages = job.formable === undefined ? batchFormable : new Set(job.formable);
        const key = job.formable === undefined ? '' : [...job.formable].sort((a, b)=>a - b).join();
        let shared = sharedBy.get(key);
        if (shared === undefined)
        {
            shared = formShared();
            sharedBy.set(key, shared);
        }
        // The pages the region was formed over are the translatable ones: a page
        // it was refused at is not among them.
        const translatable = (/** @type {number} */ address)=>formablePages.has(address >>> 12);
        const region = formRegion(read, job.entry, { ...form, translatable, shared,
            ...formedWith(job) });
        return region.hash === job.hash
            ? { region, entryTop: job.entryTop, checked: job.checked === true,
                copies: job.copies === true,
                ...(job.precision === undefined ? {} : { precision: job.precision }),
                ...(job.floats === true ? { floats: true } : {}),
                ...(job.frameFallback ? { frameFallback: job.frameFallback } : {}),
                ...(job.ownWindows === true ? { ownWindows: true } : {}) } : null;
    });
    // The job being emitted by its place among the jobs asked for, not among the formed.
    const asked = formed.flatMap((one, index)=>(one === null ? [] : [index]));
    const batch = emitBatch(/** @type {{ region: any, entryTop: number }[]} */ (
        formed.filter(one=>one !== null)), layout, features,
    options.progress === undefined ? options
        : { ...options, progress: at=>options.progress?.(asked[at]) }, cache);
    let next = 0;
    const results = formed.map(one=>(one === null
        ? { ok: /** @type {const} */ (false), message: 'changed' }
        : batch.results[next++]));
    return { ...batch, results };
}

/**
 * One region alone in its module, exported as `r0`.
 *
 * @param {import('../region.js').Region} region
 * @param {number} entryTop
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 * @param {{ simd: boolean, tailCalls: boolean, defaultNaNNegative?: boolean,
 *     armHost?: boolean }} features
 * @param {{ hash?: boolean, trapPort?: number,
 *     leaveOut?: Set<string> | string[] }} [options]
 * @returns {BuiltRegion}
 */
export function emitBuilt(region, entryTop, layout, features, options = {}){
    const batch = emitBatch([{ region, entryTop }], layout, features, options);
    const [result] = batch.results;
    if (!result.ok)
    {
        throw new Error(result.message);
    }
    const { emitMs, encodeMs } = batch;
    return { module: batch.module, ...result.region, emitMs, encodeMs };
}
