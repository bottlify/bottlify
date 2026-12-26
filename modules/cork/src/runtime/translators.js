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
import { WORKER_WORKSPACE_BYTES, workspaceRun } from '../emit/workspace.js';
import { createBatchRooms } from './batch-rooms.js';
import { batchWords, readAnswer, writeRequest } from './batch-record.js';
import { addFirstCalls } from './compiled-ahead.js';
import { ANY_TOP, keyOf } from './entries.js';
import { AGAINS } from './queue.js';
import { RUST_BYTES, RUST_MOST, addEmitters } from './emitters.js';
import { createImageScans } from './image-scans.js';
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
 * @returns {string | null}
 */
export function translatorWorkerUrl(emitRust = undefined){
    try
    {
        return emitRust === 'alone' ? new URL('./translator-rust.worker.js', import.meta.url).href
            : new URL('./translator.worker.js', import.meta.url).href;
    }
    catch {
        return null;
    }
}

/** How often in a row a region that did not come of its batch is asked for again. */
const AGAIN_MOST = 4;

/**
 * @param {object} state  the runtime's state (`state.js`), typed inside: its type is
 *     made of what this returns
 */
export function createTranslators(state){
    const rt = /** @type {import('./state.js').State} */ (state);
    const { clock, emitLayout, formOptions, found, leaveOut, profiling, ramOf, resumable,
        settings, sharedMemory, table, transfersCounted
    } = /** @type {import('./state.js').Base} */ (state);
    const { candidates, met, counts, noteHeld, noteWay, refused } = rt;

    // A run without frames has no work to hide the round trip behind.
    const workerWanted = settings.workerUrl !== undefined
        || (settings.worker ?? (settings.feed !== 'slice'
            && typeof globalThis.Worker === 'function'));
    const workerUrl = workerWanted
        ? (settings.workerUrl ?? translatorWorkerUrl(settings.emitRust)) : null;
    /** @type {Translator[]} */
    const translators = [];
    /** Whether the translators are a pool's to lend, none opened here, until the first is. */
    let awaitingLend = workerUrl !== null && settings.translators === 0;
    let workerClosed = false;
    /** @param {Translator} one */
    const isFree = one=>one.ready && !one.leaving && one.pending === null;
    /** One that can take a batch now, one that scans no image first. */
    const freeTranslator = ()=>{
        /** @type {Translator | null} */
        let scanning = null;
        // Asked at every turn of a run: a loop makes no closure.
        for (let k = 0; k < translators.length; k++)
        {
            const one = translators[k];
            if (isFree(one))
            {
                if (one.scanning !== true)
                {
                    return one;
                }
                scanning ??= one;
            }
        }
        return scanning;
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
    const translatorLoading = ()=>translators.some(one=>!one.ready)
        || (awaitingLend && translators.length === 0);
    const batchesOut = ()=>{
        for (let k = 0; k < translators.length; k++)
        {
            if (translators[k].pending !== null)
            {
                return true;
            }
        }
        return false;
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
    /**
     * Where the blocks of formed regions will be entries once they are published: at
     * any top, or at its entry's where one has x87 in it -- a block whose stack
     * has another shape there is cut, and a candidate at its own top is formed
     * once the region is published. One list for them all, made at its length.
     * @param {{ region: import('./summary.js').SummedRegion, entryTop: number,
     *     first?: boolean, cached?: object | null }[]} ones
     * @param {boolean} [stored]  of those the store answered alone
     */
    const coverKeys = (ones, stored = false)=>{
        let count = 0;
        for (let i = 0; i < ones.length; i++)
        {
            if (stored && ones[i].cached === null)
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
            if (stored && one.cached === null)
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
        for (const one of again.splice(0))
        {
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
    /**
     * A worker's translation workspace, a range of the run's memory this thread takes
     * for it; none where the run has no room, which each of its batches then fails
     * on, counted in `refused`.
     * @param {boolean} own
     * @returns {number | null}
     */
    const workerWorkspace = own=>{
        if (runOfWorkspace === null)
        {
            return null;
        }
        try
        {
            // An owned worker has no loan word. Keep its exact job past the tables.
            return runOfWorkspace.place(WORKER_WORKSPACE_BYTES + (own ? 4 : 0),
                { name: 'emit' });
        }
        catch (e){
            refused[`worker workspace: ${String(e).slice(0, 120)}`] = 1;
            return null;
        }
    };
    /** Where a worker's trial emitter lies (`emitRust`), or none: the worker then emits without.
     * @returns {{ at: number, bytes: number } | null} */
    const rustPlace = ()=>{
        if (settings.emitRust === false || runOfWorkspace === null)
        {
            return null;
        }
        return placeRust(RUST_BYTES);
    };
    /** @param {number} bytes */
    const placeRust = bytes=>{
        try
        {
            return { at: /** @type {NonNullable<typeof runOfWorkspace>} */ (runOfWorkspace)
                .place(bytes), bytes };
        }
        catch (e){
            refused[`emitter in Rust, ${bytes >> 20} MB: ${String(e).slice(0, 120)}`] = 1;
            return null;
        }
    };
    /** By address, the room a region needs of the emitter of whichever worker it goes to: those
     * alone that had none in the least.
     * @type {Map<number, number>} */
    const rustNeeds = new Map();
    /**
     * A region had no room in an emitter of so many bytes: it is to have twice as many, and is
     * asked for again as if for the first time (`askAgain`). False where that is the most there is.
     * @param {number} entry @param {number} entryTop @param {number} bytes
     */
    const wantsRoom = (entry, entryTop, bytes)=>{
        const had = rustNeeds.get(entry) ?? 0;
        const wider = Math.max(2 * bytes, had);
        if (wider > RUST_MOST)
        {
            return false;
        }
        rustNeeds.set(entry, wider);
        wider > had && met.forget(entry, entryTop, AGAINS);
        return true;
    };
    /** The room the largest of a batch needs. @param {Pending} pending
     * @param {{ jobs: { entry: number }[] }} relink */
    const rustNeedOf = ({ metas }, { jobs })=>{
        const formed = metas?.length ?? 0;
        let most = 0;
        for (let i = 0; rustNeeds.size > 0 && i < formed + jobs.length; i++)
        {
            const { entry } = metas !== undefined && i < formed ? metas[i].region
                : jobs[i - formed];
            most = Math.max(most, rustNeeds.get(entry) ?? 0);
        }
        return most;
    };
    /**
     * Has a worker's emitter lie in so many bytes from the next batch on, while it has none:
     * nothing is read where it lay.
     * @param {Translator} translator @param {number} bytes
     */
    const layRust = (translator, bytes)=>{
        const { rust } = translator;
        const wider = rust === null || rust.bytes === bytes ? null : placeRust(bytes);
        if (rust === null || wider === null)
        {
            return;
        }
        translator.rust = wider;
        translator.rustMoved = true;
        counts.emitters.grown += bytes > rust.bytes ? 1 : 0;
        runOfWorkspace?.give(rust.at);
    };
    /** The images' scans take a translator only while no batch is out. */
    const imageScans = createImageScans(runOfWorkspace, emitLayout.codeBase ?? 0,
        { wanted: settings.functionStarts === true || settings.functionStops === true,
            least: settings.functionStopBytes },
        ()=>(batchesOut() ? null : freeTranslator()));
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
     * @param {Parameters<typeof writeRequest>[1]} relink @param {ArrayBuffer[]} transfer
     */
    const postBatch = (translator, pending, relink, transfer)=>{
        translator.pending = pending;
        const { id, store, first } = pending;
        const need = rustNeedOf(pending, relink);
        need > (translator.rust?.bytes ?? 0) && layRust(translator, need);
        for (const { region } of pending.metas ?? [])
        {
            imageScans.formed(region.entry);
        }
        const version = rt.storeVersionFor(store);
        // The Rust makes a module nowhere else; for a store that keeps its bytes they are copied.
        const whole = settings.emitRust === 'alone', keeps = !borrows(store);
        const room = pending.room = whole || !keeps
            ? batchRooms.forBatch(relink.jobs.length + (first?.request.count ?? 0), whole)
            : null;
        if (translator.progress)
        {
            Atomics.store(translator.progress, 0, 0);
        }
        const cache = translator.toldCache === true || first === undefined ? undefined
            : imageScans.cache();
        translator.toldCache ||= cache !== undefined;
        translator.adapter.post(translator.words === undefined
            ? { id, relink, layout: emitLayout, features: found, room, keeps, ahead: pending.ahead,
                options: { ...fixedOptions, ...optionsNow() }, ...version }
            : { id, record: writeRequest(translator.words, relink), options: optionsNow(),
                ...first === undefined ? {} : { first: first.request, cache }, room, keeps,
                ...translator.rustMoved ? { rust: translator.rust } : {},
                ahead: pending.ahead, ...version }, transfer);
        translator.rustMoved = false;
    };

    /** What a worker says of the functions it compiled ahead (`compileFunctions`).
     * @param {{ compiledAhead?: number, aheadError?: string,
     *     firstCalls?: import('./compiled-ahead.js').FirstCalls }} said */
    const noteAhead = ({ compiledAhead: compiled = 0, aheadError, firstCalls })=>{
        counts.compiledAhead += compiled;
        if (firstCalls !== undefined)
        {
            addFirstCalls(counts.firstCalls, firstCalls);
        }
        if (aheadError !== undefined)
        {
            refused[`worker functions: ${aheadError}`] = 1;
        }
    };

    /** A matching answer returns the workspace before publication can dispatch again.
     * @param {Translator} translator
     * @param {{ id: number, batch: import('./emit-jobs.js').BuiltBatch | null,
     *     compiled?: WebAssembly.Module | null, compileError?: string,
     *     compiledAhead?: number, aheadError?: string, message?: string,
     *     emitters?: import('./emitters.js').EmittersTold,
     *     firstCalls?: import('./compiled-ahead.js').FirstCalls, large?: string[],
     *     busyMs?: number, compileMs?: number, packMs?: number, made?: { needed: number,
     *     own: number, short?: boolean }, formed?: Parameters<typeof rt.formedApart>[4] }} data
     */
    const onWorkerResults = (translator, data)=>{
        const pending = translator.pending;
        if (pending === null || data?.id !== pending.id)
        {
            return;
        }
        translator.pending = null;
        batchRooms.answered(pending.room, (pending.relink ?? pending.metas ?? [0]).length,
            data.made);
        // The regions cover their blocks until they are published.
        let covers = pending.covers ?? [];
        if (translator.leaving && translator.scanning !== true)
        {
            dropTranslator(translator);
        }
        if (!data.batch)
        {
            const why = data.message ?? 'the worker failed';
            refused[`emit: ${why}`] = 1;
            for (const one of pending.metas ?? [])
            {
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
            data.batch.rustBytes = translator.rust?.bytes;
            data.batch.moduleShort = data.made?.short;
            // The room of one region is the program's again: the next that needs it takes it anew.
            layRust(translator, RUST_BYTES);
        }
        // Compiled again on this thread at publish, which counts its own refusal.
        if (data.compileError !== undefined)
        {
            refused.workerCompile = (refused.workerCompile ?? 0) + 1;
            refused[`worker compile: ${data.compileError}`] = 1;
        }
        noteAhead(data);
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
            counts.workerCompileMs += data.compileMs ?? 0;
            counts.workerPackMs += data.packMs ?? 0;
            counts.inFlightMs += performance.now() - pending.at;
        }
        const publishedAt = clock();
        let { metas = [] } = pending;
        let { batch } = data;
        if (pending.first !== undefined && data.formed !== undefined)
        {
            ({ metas, batch } = rt.formedApart(metas, pending.first.fresh,
                pending.store, batch, data.formed));
            covers = covers.concat(cover(coverKeys(metas.filter(one=>one.first === false))));
        }
        // A credit's worth a call where the work here is bounded: a translator's
        // batch of a hundred regions held the thread for ten milliseconds
        // published at once, a relink of five hundred for six to fifteen. One
        // emitted here has held it longer emitting, and is published in the
        // call that emitted it.
        if (pending.relink)
        {
            uncoverKeys(covers);
            rt.applyRelink(pending.relink, data.batch, data.compiled ?? null, pending.store,
                rt.holding(), data.large);
        }
        else
        {
            rt.publishBatch(metas, batch, data.compiled ?? null, pending.store,
                rt.holding(), covers, data.large);
        }
        noteHeld(pending.relink ? 'a relink\'s answer' : 'a batch\'s answer', publishedAt);
        rt.stretches?.event(`${pending.relink ? 'chunk' : 'batch'} back, out ${
            Math.round(publishedAt - pending.at)} ms`);
        if (candidates.covered === 0 && !batchesOut())
        {
            rt.unclaimAll();
        }
        rt.sendNext();
    };

    /** @param {Translator} translator */
    const dropTranslator = translator=>{
        const { pending } = translator;
        imageScans.lost(translator);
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
            if (translator.rust !== null)
            {
                runOfWorkspace?.give(translator.rust.at);
                translator.rust = null;
            }
        }
    };

    /**
     * `module` once the functions exported as `ahead` are compiled on a worker
     * (`compileFunctions`), so none is at its first call here; at once where no worker is
     * ready, or where it goes meanwhile. Nor is one waited for that has a relink's chunk: the
     * code is wanted now, that is not.
     *
     * @param {WebAssembly.Module} module @param {string[]} ahead
     * @returns {Promise<WebAssembly.Module>}
     */
    const compiledAhead = (module, ahead)=>new Promise(resolve=>{
        const translator = emitLayout.placed !== true || ahead.length === 0 ? null
            : freeTranslator()
            ?? translators.find(one=>one.ready && !one.leaving && one.pending?.alone !== true);
        if (!translator || translator.workspace === null)
        {
            counts.leftToCall += ahead.length;
            resolve(module);
            return;
        }
        const id = ++rt.workerRequest;
        // One that goes silent keeps no code from running: its first call compiles it.
        const silent = setTimeout(()=>{
            counts.leftToCall += ahead.length;
            translator.asked.delete(id);
            resolve(module);
        }, settings.inFlightMs);
        translator.asked.set(id, ()=>{
            clearTimeout(silent);
            resolve(module);
        });
        translator.adapter.post({ compile: id, module, ahead }, []);
    });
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
     * A stored batch's regions cut out, or all of it, as a module with the functions named
     * compiled, made on a translator (`StoredWanted`); null where none is free or the record is
     * not in memory.
     *
     * @param {any} store @param {StoredWanted} from
     * @returns {Promise<StoredMade | null>}
     */
    const makeStored = (store, from)=>new Promise(resolve=>{
        const translator = readerOf(store);
        // One with a batch would make it after that batch: made here, it is there before.
        if (translator === undefined || translator.pending !== null)
        {
            resolve(null);
            return;
        }
        const id = ++rt.workerRequest;
        translator.asked.set(id, answer=>{
            counts.madeApart += answer?.made ? 1 : 0;
            resolve(answer?.made ?? null);
        });
        translator.adapter.post({ compile: id, from }, []);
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
            workspace: workerWorkspace(own), rust: rustPlace(), asked: new Map(),
            stored: rt.storeHere()?.recordIndex };
        awaitingLend = false;
        translators.push(translator);
        const workspace = translator.workspace === null || !runOfWorkspace ? null
            : { memory: runOfWorkspace.memory, at: translator.workspace,
                bytes: WORKER_WORKSPACE_BYTES };
        const current = own && workspace && typeof SharedArrayBuffer === 'function'
            && workspace.memory.buffer instanceof SharedArrayBuffer
            ? new Int32Array(bufferReaching(workspace.memory,
                workspace.at + workspace.bytes + 4), workspace.at + workspace.bytes, 1)
            : undefined;
        adapter.onMessage(data=>{
            if (data?.record)
            {
                if (!translator.pending || translator.pending.id !== data.id)
                {
                    return;
                }
                data.batch = readAnswer(translator.words ?? null, data.record);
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
            if (typeof data?.scan === 'number')
            {
                imageScans.answered(data);
                if (translator.leaving && translator.pending === null)
                {
                    dropTranslator(translator);
                }
                return;
            }
            if (typeof data?.compile === 'number')
            {
                noteAhead(data);
                translator.asked.get(data.compile)?.(data);
                translator.asked.delete(data.compile);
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
            imageScans.step();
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
        adapter.post({ ready: true, doorbell: settings.doorbell ?? null,
            workspace, current, setup: { layout: emitLayout, features: found, form: formOptions,
                options: fixedOptions, inFlightMs: settings.inFlightMs },
            stored: translator.stored ?? null, ...translator.rust === null ? {}
                : { rust: { ...translator.rust,
                    counts: settings.emitRust === 'counted',
                    layers: settings.emitRust === 'layers',
                    guest: runOfWorkspace?.memory === ramOf } } }, []);
    };

    /** One of the runtime's own workers opened: at the start, and in place of one that
     * went silent on a batch (`translateStep`). Nothing where the host's pool lends them. */
    const openTranslator = ()=>{
        if (workerUrl === null || settings.translators === 0)
        {
            return;
        }
        openTranslationWorker(workerUrl).then(async adapter=>{
            if (adapter !== null)
            {
                await giveRustEmitter(adapter, settings.emitRust);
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
        imageScans.leaving(translator);
        if (translator.pending === null && translator.scanning !== true)
        {
            dropTranslator(translator);
        }
    };
    /** The machine goes: the workers hold nothing the store needs, and each is
     * ended and any batch it still owes dropped. */
    const closeTranslators = ()=>{
        workerClosed = true;
        for (const translator of [...translators])
        {
            dropTranslator(translator);
        }
    };
    return {
        workerUrl,
        translators,
        compiledAhead,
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
        coveredOut,
        coverKeys,
        cover,
        uncoverKeys,
        askAgain, wantsRoom,
        cameOf,
        batchRooms,
        imageScans,
        emitOptions,
        postBatch,
        dropTranslator,
        attachTranslator,
        openTranslator,
        detachTranslator,
        closeTranslators,
    };
}
