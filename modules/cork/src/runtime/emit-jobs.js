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
 * its workers -- one implementation, so the two cannot disagree. Which emitter
 * it is they are handed (`emit-built.js`, `translator-rust.worker.js`). The
 * result is everything `packRegion` and the runtime's publication need: the
 * module bytes, the labels and their starts, the cut labels, the x87 top, the
 * retired count, and what the emitter left out (folded into the run's refusal
 * maps by the caller), all data a structured clone carries.
 */

import { digestOfText } from '../hash.js';
import { RowWriter } from './batch-rows.js';
import { ROOM } from './emitters.js';
import { TRANSFER_CHECKS_VARIANT } from './cache.js';
import { NoTables, atWorkspaceEnd } from '../emit/workspace.js';
import { HeldUnder } from './held-under.js';
import { KeptList } from '../kept-list.js';

/**
 * @typedef {Object} BuiltModule
 * @property {Uint8Array} module   every region of the batch, one function each
 * @property {import('./batch-rows.js').BatchRows} rows
 *     one per job, in order: a region the emitter failed on is left out of the module
 * @property {import('./compiled-ahead.js').Bodies} [bodies]  where it was emitted, its functions
 * @property {number} emitMs @property {number} encodeMs
 * @property {string} [digest]  `moduleDigest` of `module`, taken by a translation worker
 * @property {Uint8Array} [packed]  its record (`packRegion`) @property {Uint8Array} [framed] kept
 */

/** What emits a region into a module, or throws why it has no code for it.
 * @typedef {typeof import('../emit/region.js').emitRegion} EmitRegion */
/** What forms a relink's regions, or throws why it does not.
 * @typedef {typeof import('./relink-forming.js').relinkForming} RelinkForming */
/**
 * A batch's module being built: `m` takes the functions, `context` is what its regions are emitted
 * under. `region` says whose the last ones are (-1 for no copies), their lengths `ownBytes` and
 * `copiesBytes`; `end` answers the bytes, a record's room before them; `holds`, if there is room.
 * @typedef {{ m: Pick<import('../wasm/encoder.js').ModuleBuilder, 'importedFunctions'
 *         | 'functionFields' | 'whole'> & { functions: { length: number },
 *         holds?: (functions: number, bytes: number, hints: number, calls: number) => boolean },
 *     context: any, end: () => Uint8Array, ownBytes: number, copiesBytes: number,
 *     region: (job: number, entry: number, own: number, copies: number) => void }} BatchModule
 */
/** @typedef {(layout: import('../../../core/src/layers/cpu/engine.js').StateLayout,
 *     features: Parameters<typeof emitBatchBy>[3],
 *     options: NonNullable<Parameters<typeof emitBatchBy>[4]>, jobs: number)
 *         => BatchModule} BeginModule */
/** What emits a batch: the regions, and the module they go into.
 * @typedef {{ emitRegion: EmitRegion, beginModule: BeginModule }} Emits */
/** @typedef {import('./relink-forming.js').FormedOver} FormedOver */
/** What a batch's jobs were formed over just now on this thread: `formed` what the JavaScript read
 * and found; `held`, by job, where the Rust holds its region and the bytes of its code (`hold` of
 * `emit-rust-former.js`). @typedef {{ formed?: FormedOver, held?: (number | undefined)[] }} Over */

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
 * @param {NonNullable<Parameters<typeof emitBatchBy>[4]>} options
 */
function contextKey(layout, features, options){
    return JSON.stringify([layout.id ?? layout, features.tailCalls,
        features.defaultNaNNegative === true, features.armHost === true,
        options.hash === true, options.memory?.shared === true, options.memory?.maxPages,
        options.trapPort ?? null, options.countTransfers === true, options.blockProfile === true,
        options.wide === true, options.narrow === true,
        options.precise === true, options.place === true, options.profileCalls === true,
        options.atomic === true,
        options.resume === true, options.callReturn === true,
        options.looseStacks === true,
        options.checkReads === true, options.flat === true, options.expansion != null,
        options.alignedVectors === true,
        options.crossTailCalls !== false, [...options.leaveOut ?? []].sort(),
        ...options.watchWrites ? ['watchWrites'] : []])
        + (options.checkTransfers ? '/' + TRANSFER_CHECKS_VARIANT : '');
}

/** `contextKey` as a record says it. */
const keys = new HeldUnder((layout, features, options)=>
    digestOfText(contextKey(layout, features, options)));

/**
 * Many regions in one module, one function each: a call from one region into
 * another of the same module is a call within one compiled module, and V8's
 * cost of a tail call into another module's function grows with how many
 * modules there are -- 2000 regions a module each ran a chain of calls at
 * 219 ns a call where one module of them ran it at 6.
 *
 * @param {Emits} by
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
 *     alignedVectors?: boolean,
 *     memory?: { shared?: boolean, maxPages?: number },
 *     expansion?: import('../emit/region.js').ExpansionNote | null,
 *     progress?: (index: number) => void, room?: (length: number) => Uint8Array,
 *     kept?: boolean }}
 *     [options]
 *     kept: the answer is the next batch's too, its asker done with it by then;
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
export function emitBatchBy(by, jobs, layout, features, options = {}){
    const emission = idle.pop() ?? new Emission();
    try
    {
        return emission.run(by, jobs, layout, features, options);
    }
    finally
    {
        emission.end();
    }
}

/** @typedef {NonNullable<Parameters<typeof emitBatchBy>[1][number]>} EmitJob */

/** @type {never[]} */
const NO_JOBS = [];
/** Those emitting no batch now: a relink nested in another has its own. @type {Emission[]} */
const idle = [];

/** What a relink's jobs are formed and emitted by, past a batch's: `forming` in JavaScript, `rust`
 * asked before it, `over` what a batch's were formed over just now, `stored` whence `from` says
 * a function is taken.
 * @typedef {{ forming: ReturnType<RelinkForming>, ram: RelinkPages | undefined, form: any,
 *     formable: number[] | undefined, over: Over | undefined,
 *     rust: ReturnType<typeof import('../emit-rust-regions.js').rustEmitterBy> | null,
 *     from: (import('./stored-functions.js').StoredAt | undefined)[] | undefined,
 *     stored: ReturnType<typeof import('./stored-functions.js').storedFunctions> | undefined
 *     }} Relink */

/** A batch being emitted: one a time, its room the next one's, its answer too where its asker is
 * done with that by then (`kept`). */
class Emission {
    rows = new RowWriter();
    /** @type {import('./compiled-ahead.js').Bodies} */
    bodies = new KeptList();
    /** What the emitter is told of each region: one for them all.
     * @type {NonNullable<Parameters<EmitRegion>[2]>} */
    told = { entryTop: 0, checked: false, copies: false, precision: undefined,
        floats: false, frameFallback: 0, ownWindows: false };
    /** @type {BuiltBatch} */
    answer = { module: NO_BYTES, rows: this.rows.kept, bodies: this.bodies, emitMs: 0, encodeMs: 0,
        options: '', digest: undefined, packed: undefined, framed: undefined, how: undefined };
    /** @type {readonly (EmitJob | RelinkJob | null)[]} */
    jobs = NO_JOBS;
    /** @type {any} */
    options = null;
    /** @type {EmitRegion | null} */
    emitRegion = null;
    /** @type {BatchModule | null} */
    built = null;
    under = '';
    /** @type {string[] | undefined} */
    how = undefined;
    /** Of a relink. @type {Relink} */
    relink = { forming: /** @type {any} */ (null), ram: undefined, form: null, formable: undefined,
        over: undefined, rust: null, from: undefined, stored: undefined };
    relinks = false;

    /**
     * A relink forms one miss at a time so only one region needs to fit.
     * @param {Emits} by @param {readonly (EmitJob | RelinkJob | null)[]} jobs
     * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
     * @param {Parameters<typeof emitBatchBy>[3]} features
     * @param {NonNullable<Parameters<typeof emitBatchBy>[4]>} options
     * @returns {BuiltBatch} */
    run({ emitRegion, beginModule }, jobs, layout, features, options){
        const timed = import.meta.BOTTLIFY_DIAGNOSTICS !== false && options.timings === true;
        const kept = options.kept === true;
        const count = jobs.length;
        const built = this.built = beginModule(layout, features, options, count);
        const emitAt = timed ? performance.now() : 0;
        this.jobs = jobs;
        this.options = options;
        this.emitRegion = emitRegion;
        this.under = keys.of(layout, features, options);
        this.how = this.relinks && this.relink.from !== undefined
            ? new Array(count).fill('emitted: failed') : undefined;
        const { rows, bodies: own } = this;
        const bodies = this.bodies = kept ? own : new KeptList();
        rows.begin(count);
        bodies.clear();
        for (let index = 0; index < count; index++)
        {
            this.emit(index);
        }
        const encodedAt = timed ? performance.now() : 0;
        const answer = kept ? this.answer : { ...this.answer };
        // Room before the bytes for the record the store keeps them as (`packRegion`).
        answer.module = built.end();
        answer.rows = kept ? rows.endKept() : rows.end();
        answer.bodies = bodies;
        this.bodies = own;
        answer.emitMs = encodedAt - emitAt;
        answer.encodeMs = timed ? performance.now() - encodedAt : 0;
        answer.options = this.under;
        answer.how = this.how;
        answer.digest = answer.packed = answer.framed = undefined;
        return answer;
    }

    /** Lets go of the batch. */
    end(){
        const { relink } = this;
        this.jobs = NO_JOBS;
        this.options = this.emitRegion = this.built = null;
        this.how = undefined;
        this.relinks = false;
        relink.forming = /** @type {any} */ (null);
        relink.form = relink.rust = null;
        relink.ram = relink.formable = relink.over = relink.from = relink.stored = undefined;
        idle.push(this);
    }

    /** @param {number} index @param {string} what */
    say(index, what){
        if (this.how !== undefined)
        {
            this.how[index] = what;
        }
    }

    /** @param {number} index */
    changed(index){
        this.say(index, 'emitted: changed');
        this.rows.failed(index, 'changed');
    }

    /** @param {number} index */
    emit(index){
        const { rows, told, relinks, relink, bodies } = this;
        const { m, context } = /** @type {BatchModule} */ (this.built);
        const built = /** @type {BatchModule} */ (this.built);
        this.options.progress?.(index);
        relinks && relink.forming.begins();
        const job = this.jobs[index];
        if (job === null)
        {
            this.changed(index);
            return;
        }
        const named = 'region' in job ? job.region : job;
        const before = m.functions.length;
        try
        {
            const found = relink.from === undefined ? undefined : this.stored(index);
            let functionIndex;
            let copiesIndex = -1;
            if (typeof found === 'object')
            {
                functionIndex = found.index;
                copiesIndex = found.copies;
                rows.taken(index, found.words);
                this.say(index, 'taken');
            }
            else
            {
                told.entryTop = job.entryTop;
                told.checked = job.checked === true;
                told.copies = job.copies === true;
                told.precision = job.precision;
                told.floats = job.floats === true;
                told.frameFallback = job.frameFallback || 0;
                told.ownWindows = job.ownWindows === true;
                const apart = relinks && relink.rust !== null ? this.byRust(index) : null;
                const region = apart !== null ? null
                    : 'region' in job ? job.region : relink.forming.form(index);
                if (apart === 'changed' || apart === null && region?.hash !== named.hash)
                {
                    this.changed(index);
                    return;
                }
                this.how !== undefined && this.say(index, `emitted: ${found}`);
                const translation = apart ?? /** @type {EmitRegion} */ (this.emitRegion)(context,
                    /** @type {import('../region.js').Region} */ (region), told);
                functionIndex = translation.functionIndex;
                copiesIndex = translation.copiesIndex;
                translation.writeRow !== undefined ? translation.writeRow(rows, index)
                    : rows.emitted(index, translation);
            }
            // Named by its address, so a browser's CPU profile of the engine says which regions the
            // time went to. Its region alone calls the copies: exported to be compiled ahead of
            // that where it is worth it (`compileFunctions`).
            built.region(index, named.entry, functionIndex, copiesIndex);
            bodies.push(index);
            bodies.push(built.ownBytes);
            bodies.push(copiesIndex >= 0 ? built.copiesBytes : -1);
        }
        catch (e){
            if (e instanceof NoTables)
            {
                throw e;
            }
            // Its loops' copies are put in before its own: left there they would be read back as
            // the functions of the region before it (`ModuleFunctions`).
            m.functions.length = before;
            rows.failed(index, (e instanceof Error ? e.message : String(e)).slice(0, 160));
        }
    }

    /** A relink's function from the store, or why not. @param {number} index */
    stored(index){
        const { stored, from } = this.relink;
        return stored === undefined ? 'no store to read'
            : stored.take(/** @type {NonNullable<typeof from>} */ (from)[index],
                /** @type {RelinkJob} */ (this.jobs[index]), this.under,
                /** @type {BatchModule} */ (this.built).m);
    }

    /** A relink's region formed and emitted by the Rust, null where it is not.
     * @param {number} index @returns {import('../emit/region.js').Translation | 'changed' | null} */
    byRust(index){
        const { ram, form, formable, over, rust } = this.relink;
        const { former: { asSaid, region, take, letGo }, emitFormed, emitter } =
            /** @type {NonNullable<typeof rust>} */ (rust);
        const { context } = /** @type {BatchModule} */ (this.built);
        const pages = /** @type {RelinkPages} */ (ram);
        const job = /** @type {RelinkJob} */ (this.jobs[index]);
        const held = over?.held;
        const at = held === undefined ? 0 : held[2 * index];
        if (at === undefined)
        {
            return null;
        }
        if (take(at, held?.[2 * index + 1] ?? 0))
        {
            const made = emitFormed(context, this.told);
            // Out of room beside those held: once more with the whole of it.
            if (made !== null || emitter.why !== ROOM || !letGo())
            {
                return made;
            }
        }
        if (!asSaid(pages, form, job, job.formable ?? formable ?? pages.pages))
        {
            return null;
        }
        // Written since, or its page gone to the page file: where the JavaScript formed it too it
        // has the bytes as they were then (`over.formed`).
        const same = job.high === undefined ? region.hash === job.hash
            : region.high === job.high && region.low === job.low;
        return same ? emitFormed(context, this.told)
            : over?.formed === undefined ? 'changed' : null;
    }
}

const NO_BYTES = new Uint8Array(0);
atWorkspaceEnd(()=>idle.forEach(({ answer })=>{
    answer.module = NO_BYTES;
    answer.packed = answer.framed = undefined;
}));

/**
 * The pages a relink forms over, read in place: the guest's memory (a
 * SharedArrayBuffer when it went to a worker, so it is shared, not cloned),
 * its live frame table and flags, and which pages the regions may read. A page
 * the guest writes while they are formed fails the region's hash, or drops
 * the region itself before the relink is applied (`relinkOne`).
 *
 * @typedef {ReturnType<typeof relinkPages>} RelinkPages
 * @typedef {import('../../../core/src/layers/cpu/engine.js').StateLayout} Layout
 */

/**
 * The emitter works with offsets relative to the process or executor. Only
 * the runtime has the absolute locations needed to read the original bytes.
 * @param {ArrayBufferLike} buffer
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 * @param {number[]} pages
 */
export const relinkPages = (buffer, layout, pages)=>placesInto({ buffer, tables: layout.tables,
    mmu: layout.mmu, pageFlags: layout.pageFlags, entryBytes: layout.entryBytes,
    ramBase: layout.ramBase, codeBase: 0, pages }, buffer, layout);

/** The places as they are now, in one made before.
 * @param {{ buffer: ArrayBufferLike, tables: Layout['tables'], mmu: Layout['mmu'],
 *     pageFlags: Layout['pageFlags'], entryBytes: Layout['entryBytes'],
 *     ramBase: Layout['ramBase'], codeBase: number, pages: number[] }} into
 * @param {ArrayBufferLike} buffer @param {Layout} layout */
export function placesInto(into, buffer, layout){
    into.buffer = buffer;
    into.tables = layout.tables;
    into.mmu = layout.mmu;
    into.pageFlags = layout.pageFlags;
    into.entryBytes = layout.entryBytes;
    into.ramBase = layout.ramBase;
    into.codeBase = layout.codeBase ?? 0;
    return into;
}

/**
 * `high`, `low`: the hash's two words, where it is known by them.
 * @typedef {{entry: number, entryTop: number, hash: string, high?: number, low?: number,
 *     checked?: boolean,
 *     frameFallback?: number, ownWindows?: boolean, copies?: boolean,
 *     precision?: import('../emit/region.js').X87Precision, floats?: boolean,
 *     targets?: [number, number[]][], stops?: number[], bases?: [number, number][],
 *     formable?: number[]}} RelinkJob
 */

/**
 * A relink gathers running regions into one module. Each job keeps its own
 * allowed pages: another job's may let it follow a branch into a stub page.
 * A region that forms with another hash is answered `changed` and keeps its function.
 *
 * @param {Emits & { relinkForming: RelinkForming }} by
 * @param {{ jobs: RelinkJob[],
 *     pages?: [number, Uint8Array][], ram?: RelinkPages, formable?: number[],
 *     form: { maxBlocks: number, leafCalls?: boolean,
 *         helpers?: boolean | readonly import('../helpers.js').RuntimeHelper[] },
 *     from?: (import('./stored-functions.js').StoredAt | undefined)[] }} asked
 *     `pages` copies of every page forming read, or `ram` those pages where they lie,
 *     `formable` the ones a job without its own may span (all of the given when absent),
 *     `from` where each running region's function is stored, a module's regions together
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 * @param {{ simd: boolean, tailCalls: boolean, defaultNaNNegative?: boolean,
 *     armHost?: boolean }} features
 * @param {Parameters<typeof emitBatchBy>[4]} [options]
 * @param {ReturnType<typeof import('./stored-functions.js').storedFunctions>} [stored]
 *     the functions of the regions `from` names, taken rather than emitted
 * @param {Over} [over]
 * @param {ReturnType<typeof import('../emit-rust-regions.js').rustEmitterBy> | null} [rust]
 *     forms and emits what it can of the jobs before `emitRegion` is asked
 * @returns {BuiltBatch}
 */
export function relinkBatchBy(by, asked, layout, features, options = {}, stored = undefined,
    over = undefined, rust = null)
{
    const { jobs, ram, form, formable, from } = asked;
    const forming = by.relinkForming(asked, over?.formed);
    const emission = idle.pop() ?? new Emission();
    const { relink } = emission;
    emission.relinks = true;
    relink.forming = forming;
    relink.ram = ram;
    relink.form = form;
    relink.formable = formable;
    relink.over = over;
    relink.rust = rust === null || ram === undefined || !rust.former.reaches(ram, form) ? null
        : rust;
    relink.from = from;
    relink.stored = stored;
    try
    {
        return emission.run(by, jobs, layout, features, options);
    }
    finally
    {
        emission.end();
        rust?.former.letGo();
        stored?.release();
        forming.end();
    }
}
