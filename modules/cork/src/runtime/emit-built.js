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

import { FNV_OFFSET, POSITION_OFFSET, fnv1aStep, positionStep } from '../hash.js';
import { emitRegion, finishModule, prepareModule } from '../emit/region.js';
import { DecodeWorkspace } from '../decode/decoder.js';
import { formRegion, formShared, formationOf, formedWith } from '../region.js';
import { ModuleBuilder } from '../wasm/encoder.js';
import { readableFrameOffset } from './pages.js';
import { RECORD_ROOM, TRANSFER_CHECKS_VARIANT } from './cache.js';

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
 * @property {[number, number][]} [privateLabels]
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
 * @typedef {Object} BuiltModule
 * @property {Uint8Array} module   every region of the batch, one function each
 * @property {({ ok: true, region: BatchRegion } | { ok: false, message: string })[]} results
 *     one per job, in order: a region the emitter failed on is left out of the module
 * @property {number} emitMs
 * @property {number} encodeMs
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
    return JSON.stringify([layout.id ?? layout, features.simd, features.tailCalls,
        features.defaultNaNNegative === true, features.armHost === true,
        options.hash === true, options.memory?.shared === true, options.memory?.maxPages,
        options.trapPort ?? null, options.countTransfers === true, options.blockProfile === true,
        options.wide === true, options.narrow === true,
        options.precise === true, options.place === true, options.profileCalls === true,
        options.atomic === true,
        options.resume === true, options.callReturn === true,
        options.linkedCalls !== false, options.looseStacks === true,
        options.checkReads === true, options.flat === true, options.expansion != null,
        options.crossTailCalls !== false, [...leaveOut].sort(),
        ...options.watchWrites ? ['watchWrites'] : []])
        + (options.checkTransfers ? '/' + TRANSFER_CHECKS_VARIANT : '');
}

/** The last text hashed by `optionsOf`: a run's batches differ in it a few times. */
let lastOptions = '';
let lastHash = '';

/** `contextKey` as a record says it: sixteen digits, two lanes of FNV-1a over its characters.
 * @param {string} text */
function optionsOf(text){
    if (text !== lastOptions)
    {
        let low = FNV_OFFSET;
        let high = POSITION_OFFSET;
        for (let i = 0; i < text.length; i++)
        {
            const unit = text.charCodeAt(i) & 0xff;
            low = fnv1aStep(low, unit);
            high = positionStep(high, unit, i);
        }
        lastOptions = text;
        lastHash = [high, low].map(lane=>(lane >>> 0).toString(16).padStart(8, '0')).join('');
    }
    return lastHash;
}

/** A body renumbered for its module, written here and copied by the module (`installFunctions`). */
let scratch = new Uint8Array(1 << 16);

/**
 * A stored region's functions put into `m` after its others, the indices by which they name
 * each other renumbered for where they land, and the branch hints past a renumbered index
 * moved by the bytes it grew or shrank.
 *
 * @param {ModuleBuilder} m @param {import('./stored-functions.js').StoredFunction} stored
 * @returns {{ index: number, copies: number, region: Omit<BatchRegion, 'exportName'> }}
 */
function installFunctions(m, { functions, own, calls, body, region }){
    const count = functions.length;
    const base = m.importedFunctions + m.functions.length;
    let from = 0;
    let call = 0;
    for (let i = 0; i < count; i++)
    {
        const [typeIndex, declared, hints, length] = functions[i];
        const end = from + length;
        let bytes = count === 1 ? body : body.subarray(from, end);
        let moved = hints;
        if (call < calls.length && calls[call] < end)
        {
            if (scratch.length < length + 8 * calls.length)
            {
                scratch = new Uint8Array(2 * (length + 8 * calls.length));
            }
            moved = [...hints];
            let out = 0;
            let read = from;
            for (; call < calls.length && calls[call] < end; call += 3)
            {
                const at = calls[call];
                scratch.set(body.subarray(read, at), out);
                out += at - read;
                const before = out;
                let rest = base + calls[call + 2];
                for (; rest >= 128; rest = Math.floor(rest / 128))
                {
                    scratch[out++] = rest % 128 | 0x80;
                }
                scratch[out++] = rest;
                const grown = out - before - calls[call + 1];
                for (let k = 0; k < moved.length; k++)
                {
                    moved[k] += hints[k] > at - from ? grown : 0;
                }
                read = at + calls[call + 1];
            }
            scratch.set(body.subarray(read, end), out);
            bytes = scratch.subarray(0, out + end - read);
        }
        m.defined(typeIndex, declared, bytes, moved);
        from = end;
    }
    return { index: base + own, copies: count > 1 ? base + 1 - own : -1, region };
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
 *     callReturn?: boolean, linkedCalls?: boolean, crossTailCalls?: boolean,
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
    return emitJobs(jobs.length, index=>jobs[index], layout, features, options);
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

/** @type {any[]} */
const NOTHING = [];

/** What a set or a map holds: most of a region's are empty, and answer one array.
 * @template T @param {Iterable<T> & { size: number }} of @returns {T[]} */
const listOf = of=>(of.size === 0 ? NOTHING : [...of]);

/**
 * A relink forms one miss at a time so only one region needs to fit.
 * @param {number} count @param {(index: number) => EmitJob | RelinkJob | null} jobAt
 * @param {{ form: (index: number) => import('../region.js').Region,
 *     take?: (index: number, options: string)
 *         => import('./stored-functions.js').StoredFunction | string }} [replay]
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 * @param {Parameters<typeof emitBatch>[2]} features
 * @param {NonNullable<Parameters<typeof emitBatch>[3]>} options
 * @returns {BuiltBatch} */
function emitJobs(count, jobAt, layout, features, options, replay = undefined){
    const clock = import.meta.BOTTLIFY_DIAGNOSTICS !== false && options.timings === true
        ? ()=>performance.now() : ()=>0;
    const leaveOut = options.leaveOut instanceof Set
        ? options.leaveOut
        : new Set(options.leaveOut ?? []);
    const m = new ModuleBuilder(options.room);
    const context = prepareModule(m, layout, features, options.memory ?? {}, {
        hash: options.hash === true,
        checkTransfers: options.checkTransfers === true,
        countTransfers: options.countTransfers === true,
        blockProfile: options.blockProfile === true,
        wide: options.wide === true,
        narrow: options.narrow === true,
        precise: options.precise === true,
        atomic: options.atomic === true,
        place: options.place === true ? count : 0,
        profileCalls: options.profileCalls === true,
        resume: options.resume === true,
        callReturn: options.callReturn === true,
        linkedCalls: options.linkedCalls !== false,
        looseStacks: options.looseStacks === true,
        checkReads: options.checkReads === true,
        watchWrites: options.watchWrites === true,
        flat: options.flat === true,
        crossTailCalls: options.crossTailCalls !== false,
        leaveOut,
        expansion: options.expansion ?? null,
        ...(options.trapPort === undefined ? {} : { trapPort: options.trapPort }),
    });
    const emitAt = clock();
    const under = optionsOf(contextKey(layout, features, options, leaveOut));
    /** @type {string[] | undefined} */
    const how = replay?.take && new Array(count).fill('emitted: failed');
    /** Each job's function, for the dispatcher. @type {(number | null)[]} */
    const functions = new Array(count).fill(null);
    /** @param {number} index @param {string} what */
    const say = (index, what)=>{
        if (how !== undefined)
        {
            how[index] = what;
        }
    };
    /** @param {number} index @returns {BuiltBatch['results'][number]} */
    const changed = index=>{
        say(index, 'emitted: changed');
        return { ok: false, message: 'changed' };
    };
    /** @type {BuiltBatch['results']} */
    const results = Array.from({ length: count }, (_, index)=>{
        options.progress?.(index);
        const job = jobAt(index);
        if (job === null)
        {
            return changed(index);
        }
        const { entryTop, checked, copies, precision, floats, ownWindows, frameFallback } = job;
        const { entry, hash } = 'region' in job ? job.region : job;
        try
        {
            const found = replay?.take?.(index, under);
            let functionIndex;
            let copiesIndex = -1;
            /** @type {Omit<BatchRegion, 'exportName'>} */
            let built;
            if (typeof found === 'object')
            {
                const taken = installFunctions(m, found);
                functionIndex = taken.index;
                copiesIndex = taken.copies;
                built = taken.region;
                say(index, 'taken');
            }
            else
            {
                const region = 'region' in job ? job.region : replay?.form(index);
                if (!region || region.hash !== hash)
                {
                    return changed(index);
                }
                say(index, `emitted: ${found}`);
                // The emitter adds the function only once the region is written,
                // so a region it fails on leaves the module as it was.
                const translation = emitRegion(context, region,
                    { entryTop, checked: checked === true, copies: copies === true, precision,
                        floats: floats === true, frameFallback: frameFallback || 0,
                        ownWindows: ownWindows === true });
                functionIndex = translation.functionIndex;
                copiesIndex = translation.copiesIndex;
                const { privateLabels } = translation;
                built = {
                    labels: translation.labels,
                    ...privateLabels ? { privateLabels } : {},
                    cut: listOf(translation.cut),
                    closed: listOf(translation.closed),
                    entryTop: translation.entryTop,
                    instructions: translation.instructions,
                    unsupported: listOf(translation.unsupported),
                    refusals: listOf(translation.refusals),
                    relaxedReads: listOf(translation.relaxedReads),
                    x87RelaxedReads: translation.x87RelaxedReads,
                };
            }
            const exportName = `r${index}`;
            m.exportFunction(exportName, functionIndex);
            functions[index] = functionIndex;
            // Named by its address, so a browser's CPU profile of the engine
            // says which regions the time went to; the names in the order of
            // the functions, the copies' first (`emitCopies`).
            const named = `r${entry.toString(16).padStart(8, '0')}`;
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
    return { module, results, emitMs: encodedAt - emitAt, encodeMs: clock() - encodedAt,
        options: under, ...how ? { how } : {} };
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
 * @returns {BuiltBatch}
 */
export function relinkBatch({ jobs, pages, ram, form, formable, from }, layout, features,
    options = {}, stored = undefined)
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
    const decoder = idleDecoders.pop() ?? { workspace: new DecodeWorkspace(), chunks: [] };
    const { workspace, chunks } = decoder;
    // A writer could change a byte between its decoding and its hash. On shared memory both
    // are given the first value observed.
    /** @type {Map<number, Int16Array> | null} */
    const seen = ram && typeof SharedArrayBuffer !== 'undefined'
        && ram.buffer instanceof SharedArrayBuffer ? new Map() : null;
    // Keep only small runs of observed bytes. A jump to a distant page need
    // not copy a page, and an unread byte (-1) may still change.
    let lastRun = NaN;
    /** @type {Int16Array} */
    let bytes;
    /** @param {number} address */
    const stable = address=>{
        const run = Math.floor(address / 256);
        if (run !== lastRun)
        {
            const runs = /** @type {Map<number, Int16Array>} */ (seen);
            let held = runs.get(run);
            if (!held)
            {
                const index = runs.size;
                held = chunks[index] ?? new Int16Array(256);
                if (index < 64)
                {
                    chunks[index] = held;
                }
                runs.set(run, held.fill(-1));
            }
            bytes = held;
            lastRun = run;
        }
        const offset = address & 255;
        const byte = bytes[offset];
        return byte < 0 ? bytes[offset] = read(address) : byte;
    };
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
    const forming = { ...form, workspace,
        // The pages the region was formed over are the translatable ones: a page
        // it was refused at is not among them.
        translatable(address){
            const page = address >>> 12;
            return own === undefined ? batchFormable.has(page) : own.includes(page);
        } };
    /** @param {number} index */
    const formAt = index=>{
        lastPage = -1;
        const job = jobs[index];
        // A shared leaf must describe the very same reads. A new snapshot
        // for each job can see another thread's writes between jobs.
        if (seen)
        {
            seen.clear();
            lastRun = NaN;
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
        return formRegion(seen ? stable : read, job.entry, forming);
    };
    try
    {
        return emitJobs(jobs.length, index=>{
            lastPage = -1;
            return jobs[index];
        }, layout, features, options, { form: formAt,
            ...from ? { take: (index, under)=>(stored === undefined ? 'no store to read'
                : stored.take(from[index], jobs[index], under)) } : {} });
    }
    finally
    {
        stored?.release();
        idleDecoders.push(decoder);
    }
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
