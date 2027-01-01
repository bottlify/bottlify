/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A runtime owns or borrows translators. Each takes one batch, which holds
 * its entries until publication or cancellation.
 */

import { bufferReaching } from '@bottlify/cellar';
import { turning } from '@bottlify/cellar/advanced';
import { WORKER_WORKSPACE_BYTES, workspaceRun } from '../emit/workspace.js';
import { namedRanges, rangesNamed } from './batch-pieces.js';
import { createBatchRooms, noStretch } from './batch-rooms.js';
import { answerRead, batchOf, batchWords, isBatch, readAnswer, writeRequest }
    from './batch-record.js';
import { anyOk } from './batch-rows.js';
import { addFirstCalls } from './compiled-ahead.js';
import { ANY_TOP, keyOf } from './entries.js';
import { takesOver } from './publish.js';
import { AGAINS } from './queue.js';
import { RUST_BYTES, addEmitters, lacksRoom } from './emitters.js';
import { ASKED_MS, newAsk, placeOrAsk } from './spare-pages.js';
import { AGAIN_MS } from './table-room.js';
import { LENT_WORDS, LENT_WORDS_BYTES, answerLent } from './lent-ranges.js';
import { createAheadCompiler } from './ahead-compiler.js';
import { translatorHere } from './translator-here.js';
import { openTranslationWorker } from './translator.js';
import { giveRustEmitter } from '../emit-rust-file.js';
import { startAt, startsOf } from './standing-region.js';

/** @typedef {import('./state.js').Pending} Pending */
/** @typedef {import('./state.js').Translator} Translator */
/** @typedef {import('./translating.js').StoredWanted} StoredWanted */
/** @typedef {import('./translating.js').StoredMade} StoredMade */

/**
 * The translation worker's file, beside this one, as a host opens it for a
 * pool of its own; null where it cannot be named (a bundler that did not carry
 * the file).
 *
 * @param {unknown} [emitRust]  the setting: `'alone'` has a file of its own
 * @param {boolean} [checked]  and that held to the JavaScript (`checkEmitter`) another
 * @returns {string | null}
 */
export function translatorWorkerUrl(emitRust = undefined, checked = false){
    try
    {
        return emitRust === 'alone' && checked
            ? new URL('./translator-checked.worker.js', import.meta.url).href
            : emitRust === 'alone' ? new URL('./translator-rust.worker.js', import.meta.url).href
                : new URL('./translator.worker.js', import.meta.url).href;
    }
    catch {
        return null;
    }
}

/** The worker that compiles functions ahead, beside this file too, opened; null where it cannot. */
const openAheadWorker = async()=>openTranslationWorker(
    new URL('./ahead.worker.js', import.meta.url).href);

/** How often in a row a region that did not come of its batch is asked for again. */
const AGAIN_MOST = 4;

/** Whether one of a set is so. A walk makes an iterator: what is asked at every turn asks the
 * set's size first, 0 at most of them.
 * @template T @param {Set<T>} set @param {(one: T) => boolean} is */
export const holds = (set, is)=>{
    for (const one of set)
    {
        if (is(one))
        {
            return true;
        }
    }
    return false;
};
/** @param {{ alone?: boolean }} one */
const isAlone = one=>one.alone === true;

/**
 * @param {object} state  the runtime's state (`state.js`), typed inside: its type is
 *     made of what this returns
 */
export function createTranslators(state){
    const rt = /** @type {import('./state.js').State} */ (state);
    const { cacheVersion, clock, emitLayout, formOptions, found, leaveOut, memory, profiling,
        ramOf, resumable,
        settings, sharedMemory, table, transfersCounted
    } = /** @type {import('./state.js').Base} */ (state);
    const { candidates, met, counts, noteHeld, noteWay, refused } = rt;

    // A run without frames has no work to hide the round trip behind.
    const workerWanted = settings.workerUrl !== undefined
        || (settings.worker ?? (settings.feed !== 'slice'
            && typeof globalThis.Worker === 'function'));
    const workerUrl = workerWanted
        ? (settings.workerUrl ?? translatorWorkerUrl(settings.emitRust,
            settings.checkEmitter === true)) : null;
    /** @type {Translator[]} */
    const translators = [];
    /** Whether the translators are a pool's to lend, none opened here, until the first is. */
    let awaitingLend = workerUrl !== null && settings.translators === 0;
    let workerClosed = false;
    /** @param {Translator} one */
    const isFree = one=>one.ready && !one.leaving && one.pending === null;
    /** One that can take a batch now. */
    const freeTranslator = ()=>{
        // Asked at every turn of a run: a loop makes no closure.
        for (let k = 0; k < translators.length; k++)
        {
            if (isFree(translators[k]))
            {
                return translators[k];
            }
        }
        return null;
    };
    /** Whether any translator takes batches, free or not. */
    const translatorReady = ()=>{
        for (let k = 0; k < translators.length; k++)
        {
            if (translators[k].ready && !translators[k].leaving)
            {
                return true;
            }
        }
        return false;
    };
    /**
     * Whether a translator was made and has not loaded yet -- or none is
     * opened here and the host's pool has yet to lend the first: what is asked
     * for meanwhile is emitted here as while a worker loads.
     */
    const translatorLoading = ()=>{
        for (let k = 0; k < translators.length; k++)
        {
            if (!translators[k].ready)
            {
                return true;
            }
        }
        return awaitingLend && translators.length === 0;
    };
    /** The batches a translator answered whose modules the engine compiles: out until they are
     * published, their translators free. @type {Set<Pending>} */
    const compiling = new Set();
    const batchesOut = ()=>{
        if (compiling.size > 0)
        {
            return true;
        }
        for (let k = 0; k < translators.length; k++)
        {
            if (translators[k].pending !== null)
            {
                return true;
            }
        }
        return false;
    };
    /** Whether a step that takes over running regions (`Pending.alone`) is with a translator,
     * being compiled, or waits to be published. */
    const takingOver = ()=>{
        for (let k = 0; k < translators.length; k++)
        {
            if (translators[k].pending?.alone === true)
            {
                return true;
            }
        }
        for (let k = 0; k < rt.toPublish.length; k++)
        {
            if (rt.toPublish[k].alone)
            {
                return true;
            }
        }
        return compiling.size > 0 && holds(compiling, isAlone)
            || rt.uncompiled.size > 0 && holds(rt.uncompiled, takesOver);
    };
    /** Whether work that can wait has a translator to wait for: one here, or a pool's, which
     * takes an idle one back and lends it again. */
    const translatorComes = ()=>workerUrl !== null && !workerClosed
        && (translators.length > 0 || settings.translators === 0);
    /** How often work that waits for a translator was passed over for want of one. */
    let wanted = 0;
    let wantedSince = NaN;
    const wantTranslator = ()=>{
        wanted++;
        if (Number.isNaN(wantedSince))
        {
            wantedSince = performance.now();
        }
    };
    /** How long work has waited for a translator to be there: in all, and the longest of them,
     * the one that waits now with them. */
    const translatorWaits = ()=>{
        const { ms, longestMs, times } = counts.noTranslator;
        const now = Number.isNaN(wantedSince) ? 0 : performance.now() - wantedSince;
        return { ms: ms + now, longestMs: Math.max(longestMs, now),
            times: times + (now > 0 ? 1 : 0) };
    };
    /** What a host's pool lends by, as it rises: the milliseconds emitted here, and the times
     * work waited - it emits nothing, and the pool took the last one back as idle. */
    const translatorDemand = ()=>rt.emittedHereMs + wanted;
    /** The top a formed region's blocks will be entries at. @param {any} one */
    const coveredTop = one=>(rt.usesX87(one.region) ? one.entryTop : ANY_TOP);
    /** @param {{ first?: boolean, cached?: object | null }} one @param {string} [which] */
    const passedOver = ({ first, cached }, which)=>which !== undefined
        && (which === 'stored' ? cached === null : first !== false);
    /**
     * Where the blocks of formed regions will be entries once they are published: at
     * any top, or at its entry's where one has x87 in it -- a block whose stack
     * has another shape there is cut, and a candidate at its own top is formed
     * once the region is published. One list for them all, made at its length.
     * @param {{ region: import('./summary.js').SummedRegion, entryTop: number,
     *     first?: boolean, cached?: object | null }[]} ones
     * @param {'stored' | 'formed'} [which]  of those the store answered alone, or of those a
     *     translator formed first
     */
    const coverKeys = (ones, which = undefined)=>{
        let count = 0;
        for (let i = 0; i < ones.length; i++)
        {
            if (passedOver(ones[i], which))
            {
                continue;
            }
            // Not formed yet, what it will hold is known with the answer.
            count += ones[i].first === true ? 1 : startsOf(ones[i].region);
        }
        /** @type {number[]} */
        const keys = new Array(count);
        for (let i = 0, k = 0; i < ones.length; i++)
        {
            const one = ones[i];
            if (passedOver(one, which))
            {
                continue;
            }
            if (one.first === true)
            {
                keys[k++] = keyOf(one.region.entry, one.entryTop);
                continue;
            }
            const top = coveredTop(one);
            const starts = startsOf(one.region);
            for (let start = 0; start < starts; start++)
            {
                keys[k++] = keyOf(startAt(one.region, start), top);
            }
        }
        return keys;
    };
    /** Covered until they are published: a loop met while its module compiles would otherwise be
     * formed again by the next free worker. @param {number[]} keys @returns {number[]} the keys */
    const cover = keys=>{
        for (let k = 0; k < keys.length; k++)
        {
            const top = keys[k] % 16;
            candidates.cover((keys[k] - top) / 16, top);
        }
        return keys;
    };
    /** @param {number[] | undefined} keys */
    const uncoverKeys = keys=>{
        for (let k = 0; k < (keys?.length ?? 0); k++)
        {
            const key = /** @type {number[]} */ (keys)[k];
            const top = key % 16;
            if (candidates.uncover((key - top) / 16, top))
            {
                rt.unclaim(key);
            }
        }
        noteAgain();
    };
    /** Notes what is asked for again, but what a batch out covers: noted, it is passed over. */
    const noteAgain = ()=>{
        // One noted may ask for more, which come after.
        for (let left = again.length; left > 0; left--)
        {
            const one = /** @type {typeof again[number]} */ (again.shift());
            const { region: { entry }, entryTop } = one;
            if (coveredOut(entry, entryTop))
            {
                again.push(one);
                continue;
            }
            rt.runtimeApi?.noteHot(entry, entryTop, 256);
        }
    };
    /** @type {{ region: { entry: number }, entryTop: number }[]} */
    const again = [];
    /** The region at a key is published. @param {number} eip @param {number} top */
    const cameOf = (eip, top)=>met.forget(eip, top, AGAINS);
    /**
     * A region taken into a batch did not come of it - its code written since or made
     * otherwise by now, the translator lost - and is asked for again, now or once no batch
     * covers it: its start has been counted hot already, and the host tells of that once.
     *
     * @param {{ region: { entry: number }, entryTop: number }} one
     */
    const askAgain = one=>{
        candidates.land(one.region.entry, one.entryTop);
        // Code written all the while is left to the host's counts.
        if (met.countOf(one.region.entry, one.entryTop, AGAINS) >= AGAIN_MOST)
        {
            rt.hotWaits.left(one.region.entry, 'asked for again in vain');
            return false;
        }
        met.add(one.region.entry, one.entryTop, AGAINS);
        again.push(one);
        noteAgain();
        return true;
    };
    /** Whether a region formed and not published will have an entry at an address and top.
     * @param {number} eip @param {number} top */
    const coveredOut = (eip, top)=>candidates.covered > 0
        && (candidates.coversOf(eip, ANY_TOP) > 0 || candidates.coversOf(eip, top) > 0);
    /** The run the workers' workspaces are taken from: the host's, else this thread's own's. */
    const runOfWorkspace = settings.run ?? workspaceRun();
    /** Whether a translator's own memory is the guest's: no batch says which it is. */
    const hasRam = ramOf === runOfWorkspace?.memory;
    /**
     * A worker's translation workspace, a range of the run's memory this thread takes
     * for it; none where the run has no room, counted in `refused`: it begins once there is
     * (`attachTranslator`).
     * @param {boolean} own @param {import('./spare-pages.js').Ask} ask
     * @returns {number | null}
     */
    const workerWorkspace = (own, ask)=>{
        // An owned worker has no loan word. Keep its exact job past the tables.
        const at = runOfWorkspace === null ? null
            : placeOrAsk(runOfWorkspace, WORKER_WORKSPACE_BYTES + (own ? 4 : 0), ask);
        at === null && runOfWorkspace !== null && (refused['worker workspace: no room'] = 1);
        return at;
    };
    /** Where a worker's trial emitter lies (`emitRust`), or none: the worker then emits without.
     * @param {import('./spare-pages.js').Ask} ask
     * @returns {import('./emitters.js').RustRoom | null} */
    const rustPlace = ask=>{
        if (settings.emitRust === false || runOfWorkspace === null)
        {
            return null;
        }
        const at = placeOrAsk(runOfWorkspace, RUST_BYTES, ask);
        at === null && (refused['emitter in Rust: no room'] = 1);
        return at === null ? null : { at, bytes: RUST_BYTES, wide: emitLayout.address === 'i64' };
    };
    /**
     * A batch under way lacks room: a range more, its own until it is answered.
     * @param {Translator} translator @param {{ id: number, lack: number, turn: number }} asked
     */
    const lendMore = ({ pending, rust }, { id, lack, turn })=>{
        if (rust === null || runOfWorkspace === null)
        {
            return;
        }
        const range = pending === null || pending.id !== id ? null : batchRooms.more(lack);
        if (pending !== null && range !== null)
        {
            (pending.room ??= []).push(range);
            counts.emitters.grown++;
        }
        const end = rust.at + rust.bytes;
        answerLent(new Int32Array(bufferReaching(runOfWorkspace.memory, end),
            end - LENT_WORDS_BYTES, LENT_WORDS), turn, range);
    };
    /** What holding the Rust to the JavaScript came to: a difference is a loss, said.
     * @param {import('./emitter-check.js').Checked} checked */
    const addChecked = ({ counts: came, differ })=>{
        const into = counts.emitterChecked ??= { differ: [] };
        for (const [name, count] of Object.entries(came))
        {
            into[name] = (into[name] ?? 0) + count;
        }
        for (const one of differ)
        {
            into.differ.push(one);
            settings.onLoss?.(`the emitters differ: ${one}`);
        }
    };
    const batchRooms = createBatchRooms(runOfWorkspace, reason=>{
        refused[`batch room: ${reason.slice(0, 120)}`] = 1;
    }, import.meta.BOTTLIFY_DIAGNOSTICS !== false && settings.timings === true
        ? ()=>performance.now() : undefined);
    /** The options both the inline emitter and the worker's take. */
    const fixedOptions = {
        checkTransfers: rt.transferChecks !== undefined,
        ...(settings.watchWrites?.length ? { watchWrites: true } : {}),
        countTransfers: transfersCounted,
        blockProfile: profiling,
        hash: table !== null,
        place: table !== null && settings.dispatch === true,
        profileCalls: table !== null && settings.callTargets === true,
        callReturn: table !== null && settings.callReturn === true,
        crossTailCalls: settings.crossTailCalls !== false,
        resume: resumable,
        firstCallBytes: settings.firstCallBytes,
        precise: settings.precise === true,
        alignedVectors: settings.alignedVectors === true,
        atomic: settings.atomic === true,
        leaveOut,
        timings: import.meta.BOTTLIFY_DIAGNOSTICS !== false && settings.timings === true,
        ...(settings.trapPort === undefined ? {} : { trapPort: settings.trapPort }),
        ...(sharedMemory ? { memory: sharedMemory } : {}),
    };
    // These can change between batches on the same connection.
    const optionsNow = ()=>({
        checkReads: rt.readsChecked,
        flat: !rt.mapped,
        looseStacks: rt.loose,
    });
    /** Whether a batch for `store` can lie in the run's memory: a store that keeps
     * what it is put has an array of its own. @param {any} store */
    const borrows = store=>!store || store.lent === true;
    const emitOptions = ()=>({ ...fixedOptions, ...optionsNow(),
        room: borrows(rt.storeHere()) ? batchRooms.here : undefined });

    /**
     * A host adapter that did not acknowledge the setup still needs a self-contained request.
     * @param {Translator} translator @param {Pending} pending
     * @param {Parameters<typeof writeRequest>[1]['relink']} relink @param {ArrayBuffer[]} transfer
     */
    const postBatch = (translator, pending, relink, transfer)=>{
        translator.pending = pending;
        const { id, store, first } = pending;
        // The Rust makes a module nowhere else; for a store that keeps its bytes they are copied.
        const whole = settings.emitRust === 'alone', keeps = !borrows(store);
        const room = pending.room = whole || !keeps
            ? batchRooms.forBatch(relink.jobs.length + (first?.request.count ?? 0), whole,
                translator.stretch)
            : null;
        if (translator.progress)
        {
            Atomics.store(translator.progress, 0, 0);
        }
        translator.adapter.post(translator.words === undefined
            ? { id, relink, layout: emitLayout, features: found, room: namedRanges(room), keeps,
                ahead: pending.ahead,
                options: { ...fixedOptions, ...optionsNow() }, ...rt.storeVersionFor(store) }
            : writeRequest(translator.words, { id, relink, options: optionsNow(),
                first: first?.request, room, keeps, ahead: pending.ahead,
                storeVersion: store === null ? undefined : cacheVersion,
                frames: store?.lent === true, ownRam: hasRam,
                ownAround: memory === runOfWorkspace?.memory }), transfer);
    };

    /** A matching answer returns the workspace before publication can dispatch again.
     * @param {Translator} translator
     * @param {{ id: number, batch: import('./emit-jobs.js').BuiltBatch | null,
     *     message?: string,
     *     emitters?: import('./emitters.js').EmittersTold,
     *     firstCalls?: import('./compiled-ahead.js').FirstCalls, large?: string[],
     *     busyMs?: number, packMs?: number, made?: { needed: number,
     *     own: number, short?: boolean }, formed?: Parameters<typeof rt.formedApart>[4] }} data
     */
    const onWorkerResults = (translator, data)=>{
        const pending = translator.pending;
        if (pending === null || data?.id !== pending.id)
        {
            return;
        }
        translator.pending = null;
        // The regions cover their blocks until they are published.
        let covers = pending.covers ?? [];
        if (translator.leaving)
        {
            dropTranslator(translator);
        }
        if (!data.batch)
        {
            giveRoom(pending, data.made);
            const why = data.message ?? 'the worker failed';
            refused[`emit: ${why}`] = 1;
            const waits = lacksRoom(why);
            for (const one of pending.metas ?? [])
            {
                if (waits)
                {
                    // For as long as it takes: asked again at once and so often at most, what was
                    // hot in the moment the run was full was interpreted for good.
                    counts.noTables++;
                    rt.askWithRoom(one.region.entry, one.entryTop);
                    continue;
                }
                if (!askAgain(one) && settings.emitRust === 'alone')
                {
                    settings.onLoss?.(`the code at 0x${one.region.entry.toString(16)} is left`
                        + ` to the interpreter: ${why}`);
                }
            }
            uncoverKeys(covers);
            return;
        }
        counts.workerMs += data.batch.emitMs + data.batch.encodeMs;
        if (data.emitters !== undefined)
        {
            addEmitters(counts.emitters, data.emitters);
        }
        if (data.firstCalls !== undefined)
        {
            addFirstCalls(counts.firstCalls, data.firstCalls);
        }
        if (settings.timings === true)
        {
            for (const one of pending.metas ?? [])
            {
                for (const start of one.region.entries)
                {
                    noteWay(start, 'answered');
                }
            }
            counts.workerBusyMs += data.busyMs ?? 0;
            counts.workerEmitMs += data.batch.emitMs;
            counts.workerEncodeMs += data.batch.encodeMs;
            counts.workerPackMs += data.packMs ?? 0;
            counts.inFlightMs += performance.now() - pending.at;
        }
        let { metas = [] } = pending;
        const { batch } = data;
        if (pending.first !== undefined && data.formed !== undefined)
        {
            metas = rt.formedApart(metas, pending.first.fresh, pending.store, batch, data.formed);
            rt.askDone(pending.first);
            pending.first = undefined;
            covers = covers.concat(cover(coverKeys(metas, 'formed')));
        }
        const answer = { metas, batch, covers, large: data.large };
        if (anyOk(batch.rows))
        {
            compileAnswer(pending, answer, data.made);
        }
        else
        {
            // No function in its module: what became of each region is all there is to publish.
            publishAnswer(pending, null, answer);
            giveRoom(pending, data.made);
        }
        rt.sendNext();
    };
    /** The run's pages lent for a batch go back: it is stored from there as it is published.
     * @param {Pending} pending @param {{ needed: number, own: number } | undefined} made */
    const giveRoom = (pending, made)=>batchRooms.answered(pending.room,
        (pending.relink ?? pending.metas ?? [0]).length, made);
    /** @param {Promise<WebAssembly.Module>} compiled @param {any} ahead */
    const withAhead = async(compiled, ahead)=>compiledAhead(await compiled, ahead);
    /** An answer's bytes compiled, and what is asked ahead of them, those left out passed over.
     * @param {Pending} pending @param {Uint8Array} bytes */
    const moduleOf = (pending, bytes)=>{
        const { ahead } = pending;
        const compiled = turning(WebAssembly.compile(/** @type {Uint8Array<ArrayBuffer>} */ (
            bytes)));
        return ahead === undefined || ahead.length === 0 ? compiled
            : withAhead(compiled, ahead);
    };
    /** What is left of an answer whose module was refused, in one of its own.
     * @param {Pending} pending @param {Parameters<typeof publishAnswer>[2]} rest */
    const publishRest = async(pending, rest)=>publishAnswer(pending,
        anyOk(rest.batch.rows) ? await moduleOf(pending, rest.batch.module) : null, rest);
    /**
     * An answer's module compiled by the engine, then published.
     * @param {Pending} pending @param {Parameters<typeof publishAnswer>[2]} answer
     * @param {{ needed: number, own: number } | undefined} made
     */
    const compileAnswer = async(pending, answer, made)=>{
        const { batch, covers } = answer;
        compiling.add(pending);
        const compiledAt = clock();
        try
        {
            let module;
            try
            {
                // Its bytes copied by the time the call returns, from the run's memory where
                // they lie.
                module = await moduleOf(pending, batch.module);
            }
            catch (e){
                await answerRefused(pending, answer, e);
                return;
            }
            counts.compileMs += clock() - compiledAt;
            publishAnswer(pending, module, answer);
        }
        catch (e){
            // Said as a forming that failed is, its code left interpreted: what is covered
            // still, by no batch that waits to be published, is let go.
            settings.onLoss?.(`publishing hot code failed, it runs interpreted: ${
                /** @type {any} */ (e)?.stack ?? e}`);
            if (!pending.relink && !isPublishing(covers))
            {
                uncoverKeys(covers);
            }
        }
        finally
        {
            compiling.delete(pending);
            giveRoom(pending, made);
            if (candidates.covered === 0 && !batchesOut())
            {
                rt.unclaimAll();
            }
            rt.sendNext();
        }
    };
    /** Whether a batch that covers these keys waits to be published. @param {number[]} covers */
    const isPublishing = covers=>rt.toPublish.some(one=>one.covers === covers);
    /** The engine refused an answer's module: what of it is sound is published.
     * @param {Pending} pending @param {Parameters<typeof publishAnswer>[2]} answer
     * @param {unknown} e */
    const answerRefused = (pending, answer, e)=>{
        const { metas, batch, covers } = answer;
        refused.batch = (refused.batch ?? 0) + 1;
        refused[`batch: ${String(e).slice(0, 120)}`] = 1;
        const part = workerClosed ? null
            : rt.withoutRefused(batch, e, pending.relink ?? metas);
        if (part === null)
        {
            metas.forEach(askAgain);
            uncoverKeys(covers);
            return undefined;
        }
        return publishRest(pending, { ...answer, batch: part });
    };
    /**
     * A translator's answer published, its module compiled: a credit's worth a call where the
     * work here is bounded, as a batch of a hundred regions held the thread for ten milliseconds
     * published at once, a relink of five hundred for six to fifteen.
     *
     * @param {Pending} pending @param {WebAssembly.Module | null} module
     * @param {{ metas: any[], batch: import('./emit-jobs.js').BuiltBatch, covers: number[],
     *     large?: string[] }} answer
     */
    const publishAnswer = (pending, module, { metas, batch, covers, large })=>{
        if (workerClosed)
        {
            uncoverKeys(covers);
            return;
        }
        const publishedAt = clock();
        if (pending.relink)
        {
            uncoverKeys(covers);
            rt.applyRelink(pending.relink, batch, module, pending.store, rt.holding(), large);
        }
        else
        {
            rt.publishBatch(metas, batch, module, pending.store, rt.holding(), covers, large);
        }
        noteHeld(pending.relink ? 'a relink\'s answer' : 'a batch\'s answer', publishedAt);
        rt.stretches?.event(`${pending.relink ? 'chunk' : 'batch'} back, out ${
            Math.round(publishedAt - pending.at)} ms`);
    };

    /** @param {Translator} translator */
    const dropTranslator = translator=>{
        const { pending } = translator;
        translator.asked.forEach(answered=>answered(null));
        translator.asked.clear();
        if (pending)
        {
            translator.pending = null;
            (pending.metas ?? []).forEach(askAgain);
            uncoverKeys(pending.covers);
            if (pending.first !== undefined)
            {
                rt.claimsAstray();
            }
        }
        const at = translators.indexOf(translator);
        if (at >= 0)
        {
            translators.splice(at, 1);
        }
        translator.adapter.terminate();
        // A worker given up on a batch may still be writing its tables and its module:
        // their ranges stay taken rather than be handed to another.
        if (translator.workspace !== null && !pending)
        {
            /** @type {NonNullable<typeof runOfWorkspace>} */ (runOfWorkspace).give(
                translator.workspace);
            translator.workspace = null;
            batchRooms.giveOwn(translator.stretch);
            if (translator.rust !== null)
            {
                runOfWorkspace?.give(translator.rust.at);
                translator.rust = null;
            }
        }
    };

    /** What compiles functions ahead, or null where none is to: its workers are no translators,
     * and end (`ahead-compiler.js`). */
    const aheadCompiler = workerUrl === null || !sharedMemory || emitLayout.placed !== true
        || settings.firstCallBytes === Infinity ? null
        : createAheadCompiler(settings.openAhead ?? openAheadWorker,
            { memory, layout: emitLayout, doorbell: settings.doorbell ?? null },
            { silentMs: settings.inFlightMs });
    /**
     * `module` once the functions exported as `ahead` are compiled on a worker, so none is at its
     * first call here; as it is where no worker compiles them, or one goes meanwhile. Where the
     * engine compiles nothing at a first call no worker is handed one.
     *
     * @param {WebAssembly.Module} module @param {string[]} ahead
     * @returns {Promise<WebAssembly.Module>}
     */
    const compiledAhead = async(module, ahead)=>{
        if (ahead.length === 0 || settings.firstCallBytes === Infinity)
        {
            return module;
        }
        const compiled = await aheadCompiler?.compile(module, ahead) ?? null;
        if (compiled === null)
        {
            counts.leftToCall += ahead.length;
            return module;
        }
        counts.compiledAhead += compiled.compiledAhead;
        if (compiled.aheadError !== '')
        {
            refused[`worker functions: ${compiled.aheadError}`] = 1;
        }
        return module;
    };
    /** A translator that reads `store` itself, or none. @param {any} store */
    const readerOf = store=>{
        const able = translators.filter(one=>one.ready && !one.leaving && one.workspace !== null
            && one.stored === store.recordIndex && one.pending?.alone !== true);
        return able.find(one=>one.pending === null) ?? able[0];
    };
    /** Whether a translator can make a module of what `store` holds (`makeStored`).
     * @param {any} store */
    const makesStored = store=>store.recordIndex !== undefined
        && typeof store.nameOf === 'function' && typeof store.warm === 'function'
        && readerOf(store) !== undefined;
    /**
     * A stored batch's regions cut out, or all of it, as a module made on a translator
     * (`StoredWanted`) and compiled by the engine; null where none is free or the record is not
     * in memory.
     *
     * @param {any} store @param {StoredWanted} from
     * @returns {Promise<Omit<StoredMade, 'module'> & { module: WebAssembly.Module } | null>}
     */
    const makeStored = async(store, from)=>{
        const translator = readerOf(store);
        // One with a batch would make it after that batch: made here, it is there before.
        if (translator === undefined || translator.pending !== null)
        {
            return null;
        }
        const room = batchRooms.forBatch(from.names.length);
        const answer = await askedOf(translator, { from, room: namedRanges(room) });
        if (answer === null)
        {
            // The translator gone, which may be writing there still: its room stays taken.
            return null;
        }
        const { made } = answer;
        const [bytes] = made === undefined ? [] : made.module instanceof Uint8Array
            ? [made.module] : rangesNamed(made.module,
                /** @type {NonNullable<typeof runOfWorkspace>} */ (runOfWorkspace).memory);
        const module = bytes === undefined ? null : turning(WebAssembly.compile(
            /** @type {Uint8Array<ArrayBuffer>} */ (bytes)));
        // Its bytes copied by the time the call returned.
        batchRooms.back(room);
        if (made === undefined || module === null)
        {
            return null;
        }
        counts.madeApart++;
        return { ...made, module: await module };
    };
    /** What a translator answers an ask that is no batch, null where it goes meanwhile.
     * @param {Translator} translator @param {{ from: StoredWanted, room: number[] | null }} ask
     * @returns {Promise<{ made?: StoredMade } | null>} */
    const askedOf = (translator, ask)=>new Promise(resolve=>{
        const id = ++rt.workerRequest;
        translator.asked.set(id, resolve);
        translator.adapter.post({ compile: id, ...ask }, []);
    });

    /**
     * A translation worker taken on: a worker the runtime opened, or one a
     * host's pool lends it. It is made at once and loads its modules after: a
     * batch posted before then waited out the load -- a quarter of a second
     * from source -- while inline it would have run. So the batches go to it
     * only once it has answered a first message of its own, and are emitted
     * inline until then (while no other translator is ready).
     *
     * @param {import('./translator.js').WorkerAdapter} adapter @param {boolean} [own]
     */
    const attachTranslator = (adapter, own = false)=>{
        if (workerClosed || settings.translateFirst)
        {
            adapter.terminate();
            return;
        }
        /** @type {Translator} */
        const translator = { adapter, own, ready: false, pending: null, leaving: false,
            workspace: null, rust: null, stretch: noStretch(), asked: new Map(),
            stored: rt.storeHere()?.recordIndex };
        awaitingLend = false;
        translators.push(translator);
        /** @type {{ memory: WebAssembly.Memory, at: number, bytes: number } | null} */
        let workspace = null;
        /** @type {Int32Array | undefined} */
        let current;
        const since = performance.now();
        const asks = { workspace: newAsk(), rust: newAsk() };
        // Loading as far as anyone asks until the run has room for its tables: begun with none,
        // each of its batches failed for as long as it was there.
        const begin = ()=>{
            if (workerClosed || !translators.includes(translator))
            {
                return;
            }
            translator.workspace = workerWorkspace(own, asks.workspace);
            translator.rust = translator.workspace === null ? null : rustPlace(asks.rust);
            // By the Rust alone it is as useless without a place for that; beside the JavaScript
            // it is waited for as long as places are asked for.
            const roomless = translator.workspace === null || translator.rust === null
                && (settings.emitRust === 'alone'
                    || settings.emitRust !== false && performance.now() - since < ASKED_MS);
            if (roomless && runOfWorkspace !== null)
            {
                translator.workspace !== null && runOfWorkspace.give(translator.workspace);
                translator.workspace = null;
                counts.noTables++;
                setTimeout(begin, AGAIN_MS);
                return;
            }
            workspace = translator.workspace === null || !runOfWorkspace ? null
                : { memory: runOfWorkspace.memory, at: translator.workspace,
                    bytes: WORKER_WORKSPACE_BYTES };
            current = own && workspace && typeof SharedArrayBuffer === 'function'
                && workspace.memory.buffer instanceof SharedArrayBuffer
                ? new Int32Array(bufferReaching(workspace.memory,
                    workspace.at + workspace.bytes + 4), workspace.at + workspace.bytes, 1)
                : undefined;
            adapter.post({ ready: true, doorbell: settings.doorbell ?? null,
                workspace, current, setup: { layout: emitLayout, features: found,
                    form: formOptions, options: fixedOptions, inFlightMs: settings.inFlightMs },
                stored: translator.stored ?? null, ...translator.rust === null ? {}
                    : { rust: { ...translator.rust, counts: settings.emitRust === 'counted',
                        layers: settings.emitRust === 'layers',
                        guest: runOfWorkspace?.memory === ramOf } } }, []);
        };
        adapter.onMessage(data=>{
            if (isBatch(data))
            {
                if (translator.words && translator.pending?.id === batchOf(data))
                {
                    onWorkerResults(translator, readAnswer(translator.words, data,
                        runOfWorkspace?.memory));
                    answerRead();
                    rt.sendNext();
                }
                return;
            }
            if (data?.checked !== undefined)
            {
                addChecked(data.checked);
                return;
            }
            if (data?.ready === true)
            {
                if (data.indexed)
                {
                    translator.words = batchWords(workspace);
                    translator.progress = data.progress ?? current;
                }
                if (data.noRust !== undefined)
                {
                    refused[`emitter in Rust: ${data.noRust}`] = 1;
                    settings.onLoss?.(`the emitter in Rust did not load: ${data.noRust}`);
                }
                translator.ready = true;
                counts.noTranslator = translatorWaits();
                wantedSince = NaN;
                // What waited for it goes now.
                rt.sendNext();
                return;
            }
            if (typeof data?.compile === 'number')
            {
                translator.asked.get(data.compile)?.(data);
                translator.asked.delete(data.compile);
                return;
            }
            if (typeof data?.lack === 'number')
            {
                lendMore(translator, data);
                return;
            }
            if (typeof data?.alive === 'number')
            {
                // Its sign of life, and the job it is on (`overdue`'s clock).
                const { pending } = translator;
                if (pending !== null && data.id === pending.id)
                {
                    pending.heard = performance.now();
                    pending.doing = translator.progress
                        ? Atomics.load(translator.progress, 0) - 1 : data.alive;
                }
                return;
            }
            onWorkerResults(translator, data);
            // A translator free beside others still out takes the next batch
            // now rather than at the host's next ask.
            rt.sendNext();
        });
        adapter.onLost(reason=>{
            // A worker that cannot load or has died answers nothing again:
            // its batch is given up so the next one is not held behind it,
            // and emitting goes back inline once no translator is left.
            if (!translators.includes(translator))
            {
                return;
            }
            refused[`worker: ${reason}`] = 1;
            dropTranslator(translator);
            sayNone(reason);
        });
        begin();
    };

    /** One of the runtime's own workers opened: at the start, and in place of one that
     * went silent on a batch (`translateStep`). Nothing where the host's pool lends them. */
    const openTranslator = ()=>{
        if (workerUrl === null || settings.translators === 0)
        {
            return;
        }
        if (settings.worker === 'here')
        {
            attachTranslator(translatorHere(), true);
            return;
        }
        openTranslationWorker(workerUrl).then(async adapter=>{
            if (adapter !== null)
            {
                await giveRustEmitter(adapter, settings.emitRust, emitLayout.address === 'i64');
                attachTranslator(adapter, true);
                return;
            }
            sayNone('no worker could be opened');
        }, e=>sayNone(String(e)));
    };
    /** A thread that emits nothing has nobody to translate for it: said, not waited out.
     * @param {string} why */
    const sayNone = why=>{
        if (rt.emitter === null && translators.length === 0 && settings.translate)
        {
            settings.onLoss?.(`the program is left to the interpreter: no translator, ${why}`);
        }
    };
    if (workerUrl === null)
    {
        sayNone('and none is to be opened');
    }
    /**
     * A translator asked to go: it takes no batch from now on, and goes as
     * soon as the one it holds is back.
     * @param {import('./translator.js').WorkerAdapter} adapter
     */
    const detachTranslator = adapter=>{
        const translator = translators.find(one=>one.adapter === adapter);
        if (translator === undefined)
        {
            return;
        }
        translator.leaving = true;
        if (translator.pending === null)
        {
            dropTranslator(translator);
        }
    };
    /** The machine goes: the workers hold nothing the store needs, and each is
     * ended and any batch it still owes dropped. */
    const closeTranslators = ()=>{
        workerClosed = true;
        aheadCompiler?.close();
        batchRooms.close();
        for (const translator of [...translators])
        {
            dropTranslator(translator);
        }
    };
    return {
        workerUrl,
        hasRam,
        translators,
        compiling,
        compiledAhead,
        aheadWorkers: ()=>aheadCompiler?.workers() ?? { opened: 0, now: 0 },
        makesStored,
        makeStored,
        get awaitingLend(){ return awaitingLend; },
        get workerClosed(){ return workerClosed; },
        freeTranslator,
        translatorReady,
        translatorLoading,
        translatorComes,
        translatorWaits,
        wantTranslator,
        translatorDemand,
        batchesOut,
        takingOver,
        coveredOut,
        coverKeys,
        cover,
        uncoverKeys,
        askAgain,
        cameOf,
        batchRooms,
        emitOptions,
        postBatch,
        dropTranslator,
        attachTranslator,
        openTranslator,
        detachTranslator,
        closeTranslators,
    };
}
