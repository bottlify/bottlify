/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A worker forms jobs from the pages the executor read. It emits and compiles
 * one module for the batch, leaving publication to the executor. What emits is
 * its entry's: `translator.worker.js`, `translator-rust.worker.js`.
 */

import './last-words.js';
import { bufferReaching, createReader, openDoorbell, openWords } from '@bottlify/cellar';
import { piecesOf } from './batch-rooms.js';
import { LENT_WORDS_BYTES, rangesFrom } from './lent-ranges.js';
import { batchWords, readRequest, transferOf, writeAnswer } from './batch-record.js';
import { placeWorkerWorkspace } from '../emit/workspace.js';
import { RUST_GIVEN, loadRustEmitter, takeRustEmitter } from '../emit-rust-file.js';
import { moduleDigest, packRegion } from './cache.js';
import { storedIn } from './stored-functions.js';
import { framing } from './record-frame.js';
import { relinkBatchBy } from './emit-jobs.js';
import { formBatchBy } from './first-batch.js';
import { readJobs, writeFirsts } from './first-rows.js';
import { FIRST_CALL_BYTES, compileFunctions, firstCallsOf } from './compiled-ahead.js';
import { cutWorth } from './cut-module.js';

/**
 * The pool reads tenths of a millisecond worked, regions emitted and the
 * current batch's start. Count work in progress when a batch outlasts the
 * sampling window.
 * @typedef {ReturnType<typeof openWords>} Loan
 * @typedef {{ memory: WebAssembly.Memory | SharedArrayBuffer, at: number, count: number }} Place
 */
const WORKED = 0, REGIONS = 1, BEGAN = 2, STATE = 3, JOB = 4;
const SERVING = 1, FORGET = 0, RETURNED = -1;


/**
 * A batch's module compiled on this worker, or the engine's reason it was not:
 * the engine thread then compiles it itself and counts this refusal, which a
 * worker short of memory may meet where that thread does not.
 *
 * @param {Uint8Array} bytes
 * @returns {{ compiled: WebAssembly.Module | null, compileError?: string }}
 */
export function compileHere(bytes){
    try
    {
        return { compiled: new WebAssembly.Module(/** @type {Uint8Array<ArrayBuffer>} */ (bytes)) };
    }
    catch (e){
        return { compiled: null, compileError: String(e).slice(0, 160) };
    }
}

/**
 * How many of a module's functions were compiled here (`compileFunctions`), or why they were
 * not: the engine thread then compiles each as it meets it, and the reason is counted.
 *
 * @param {Parameters<typeof compileFunctions>} of
 * @returns {{ compiledAhead?: number, aheadError?: string }}
 */
function aheadHere(...of){
    try
    {
        return { compiledAhead: compileFunctions(...of) };
    }
    catch (e){
        return { aheadError: String(e).slice(0, 160) };
    }
}

/**
 * What an engine's thread wants of a stored batch: its record's name, the exports of the
 * regions, and what its cuts have cost (`cutWorth`).
 * @typedef {{ name: string, names: string[], spent: number }} StoredWanted
 */
/** The module made of it: `cut` where it is not the whole batch, its bytes' `length`, and the
 * batch's `bytes`.
 * @typedef {{ module: WebAssembly.Module, cut: boolean, length: number, bytes: number }} StoredMade
 */
/**
 * @param {ReturnType<typeof storedIn>} stored @param {StoredWanted} from
 * @param {WebAssembly.Memory} memory
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 * @param {import('../wasm/features.js').Features} features
 * @returns {{ made?: StoredMade, compiledAhead?: number, aheadError?: string }}
 */
function storedHere(stored, { name, names, spent }, memory, layout, features){
    const batch = stored.module(name);
    if (batch === null)
    {
        return {};
    }
    const cut = cutWorth(batch, new Set(names), spent);
    const bytes = cut ?? batch;
    const { compiled } = compileHere(bytes);
    return compiled === null ? {} : { made: { module: compiled, cut: cut !== null,
        length: bytes.length, bytes: batch.length },
    // Its functions too, where a range no memory reaches stops them (`compileFunctions`).
    ...layout.placed === true ? aheadHere(compiled, memory, layout, features, names) : {} };
}

/** A batch's request with the regions formed here past those it named.
 * @param {ReturnType<typeof readRequest>} asked @param {ReturnType<typeof formBatchBy>} formed
 * @returns {ReturnType<typeof readRequest>} */
const withFormed = (asked, { jobs, pages })=>({ ...asked, jobs: [...asked.jobs, ...jobs],
    ram: asked.ram && { ...asked.ram, pages: [...new Set([...asked.ram.pages, ...pages])] } });

/**
 * A lent worker can serve several runtimes. Only the active batch may use
 * this thread's tables, and each connection owns its cache reader and clock.
 * @param {Emitting} emitting @param {(message: any, transfer: any[]) => void} send
 * @param {Loan | null} [loan]
 */
function connection(emitting, send, loan = null){
    /** The stored functions of a relink, where the store's records lie in the run's cache.
     * @type {ReturnType<typeof storedIn> | undefined} */
    let stored;
    /** @type {Float64Array | null} */
    let words = null;
    /** Where the batch under way makes its module and the functions it hands over. */
    let room = piecesOf(null);
    /** Reads the images' maps in the run's cache, told of once: its memory comes as another
     * object each time. @type {import('@bottlify/cellar').Reader | null} */
    let maps = null;
    /** @param {number} length */
    const take = length=>room.take(length);
    /** @type {any} */
    let setup;
    const progress = loan && loan.place.count > JOB ? loan.view.subarray(JOB, JOB + 1) : undefined;
    /** @type {Int32Array | undefined} */
    let job;
    let current = 0, next = 0, interval = 0;
    /** Job numbers increase within a batch. A long job must still time out.
     * @param {number} index */
    const began = index=>{
        if (job)
        {
            Atomics.store(job, 0, index + 1);
        }
        if (!progress && performance.now() >= next)
        {
            send({ id: current, alive: index }, []);
            next = performance.now() + interval;
        }
    };
    /** The trial emitter its runtime gave a place (`emitRust`), asked at its batches alone.
     * @type {ReturnType<typeof import('../emit-rust-told.js').rustEmitter> | null} */
    let rust = null;
    /** Asks the runtime for a range more, in the middle of a batch.
     * @type {ReturnType<typeof rangesFrom> | null} */
    let ranges = null;
    /** The workspace its runtime gave (`placeWorkerWorkspace`).
     * @type {{ memory: WebAssembly.Memory, at: number, bytes: number } | null} */
    let workspace = null;
    /** @type {{ posted: Int32Array, postedAt: number,
     *     bell: import('@bottlify/cellar').Doorbell } | null} */
    let doorbell = null;
    /**
     * Rings the engine's doorbell (Cellar's, whose layout is its own), after the answer
     * is posted, and counts the message in the host's `posted` word.
     */
    const ring = ()=>{
        if (doorbell)
        {
            Atomics.add(doorbell.posted, doorbell.postedAt, 1);
            doorbell.bell.ring();
        }
    };
    /** The images scanned behind the batches. */
    const scans = emitting.scanJobs?.(answer=>{
        send(answer, []);
        ring();
    }, ()=>loan === null || loan.load(STATE) === SERVING);
    /** @param {{ id: number, options: any, ready?: boolean, setup?: any, current?: Int32Array,
     *     record: ReturnType<typeof import('./batch-record.js').writeRequest>,
     *     doorbell?: any, compile?: number, module?: WebAssembly.Module, ahead?: string[],
     *     cache?: import('@bottlify/cellar').SharedIndex, scan?: number, from?: StoredWanted,
     *     first?: import('./state.js').FirstAsk['request'], storeVersion?: number,
     *     frames?: boolean, placed?: boolean, room?: Uint8Array[] | null, keeps?: boolean,
     *     workspace?: { memory: WebAssembly.Memory, at: number, bytes: number } | null,
     *     rust?: import('./emitters.js').RustPlace,
     *     stored?: import('@bottlify/cellar').SharedIndex | null }} data
     */
    return data=>{
        if (data?.ready === true)
        {
            const given = data.doorbell;
            // The range of the run's memory its runtime took for this worker's
            // translations: placed at each of its batches, as a lent worker serves others.
            workspace = data.workspace ?? null;
            setup = data.setup;
            words = batchWords(workspace);
            job = progress ?? data.current;
            interval = Math.min(250, (setup?.inFlightMs ?? 1000) / 4);
            stored = data.stored ? storedIn(data.stored) : undefined;
            doorbell = given ? {
                posted: new Int32Array(given.posted.buffer), postedAt: given.posted.index,
                bell: openDoorbell(given.bell),
            } : null;
            // Loaded: the runtime sends batches from here on.
            /** @param {string} [noRust]  why the emitter asked for did not come */
            const loaded = noRust=>{
                send({ ready: true, ...setup ? { indexed: true, progress } : {},
                    ...noRust === undefined ? {} : { noRust } }, []);
                ring();
            };
            const asked = data.rust;
            if (asked === undefined || workspace === null)
            {
                loaded();
                return;
            }
            const { memory } = workspace;
            emitting.load().then(async({ rustEmitter })=>{
                const module = await loadRustEmitter();
                const own = asked.bytes - LENT_WORDS_BYTES;
                ranges = rangesFrom(new Int32Array(bufferReaching(memory, asked.at + asked.bytes),
                    asked.at + own, 2), ask=>{
                    send({ id: current, ...ask }, []);
                    ring();
                });
                rust = rustEmitter(memory, asked.at, module, { ...asked, room: own,
                    lend: ranges.lent });
            }).then(()=>loaded(), e=>loaded(String(e).slice(0, 200)));
            return;
        }
        if (data.scan !== undefined)
        {
            scans === undefined ? send({ scan: data.scan, end: { why: 'no scanner here' } }, [])
                : scans(/** @type {import('./scan-job.js').ScanAsk} */ (data));
            return;
        }
        const { id, storeVersion, frames } = data;
        const { layout, features, options } = setup;
        if (data.from !== undefined)
        {
            send({ compile: data.compile, ...workspace === null || stored === undefined ? {}
                : storedHere(stored, data.from, workspace.memory, layout, features) }, []);
            ring();
            return;
        }
        if (data.module !== undefined)
        {
            // A stored module, compiled on the engine's side of the store's read.
            send({ compile: data.compile, ...workspace === null ? {}
                : aheadHere(data.module, workspace.memory, layout, features,
                    data.ahead ?? []) }, []);
            ring();
            return;
        }
        // The whole of what the batch held this worker for, forming a relink and
        // compiling included: how busy the worker is, which its parts do not say.
        const started = performance.now();
        if (loan)
        {
            // The low word of the shared clock, with zero reserved for idle.
            loan.store(BEGAN, (Math.floor(performance.timeOrigin + started) | 0) || 1);
        }
        current = id;
        next = job ? started + interval : 0;
        Object.assign(options, data.options);
        options.progress = began;
        room = piecesOf(data.room, data.keeps, bytes=>{
            const at = workspace === null ? 0 : ranges?.lent(bytes) ?? 0;
            return at === 0 ? null : new Uint8Array(bufferReaching(
                /** @type {{ memory: WebAssembly.Memory }} */ (workspace).memory, at + bytes), at,
            bytes);
        });
        options.room = take;
        try
        {
            if (!workspace)
            {
                throw new Error('cork: no workspace for this translator');
            }
            placeWorkerWorkspace(workspace.memory, workspace.at, workspace.bytes);
            emitting.first(rust, room);
            const asked = readRequest(words, data.record, setup.form);
            const forms = rust?.forms ? rust : null;
            maps = data.cache === undefined ? maps : createReader({ shared: data.cache,
                keeper: { ownThread: false, reserve: ()=>false, raise: ()=>false,
                    raiseLater(){}, drop(){} } });
            const formed = data.first === undefined ? null
                : formBatchBy(emitting.firstForming, { ...data.first,
                    jobs: readJobs(data.first.jobs, data.first.count),
                    form: setup.form, maps, former: forms?.former },
                index=>began(asked.jobs.length + index));
            const request = formed === null ? asked : withFormed(asked, formed);
            if (formed !== null)
            {
                options.progress = (/** @type {number} */ index)=>began(index < asked.jobs.length
                    ? index : asked.jobs.length + formed.from[index - asked.jobs.length]);
            }
            // One with jobs of its own reads them anew.
            const batch = relinkBatchBy(emitting, request, layout, features, options,
                stored, asked.jobs.length === 0 ? formed?.over : undefined, forms);
            // Before the answer, with which what was lent goes back.
            rust?.rust.narrow();
            // The executor only has to instantiate the compiled handle.
            const compileAt = performance.now();
            const { compiled, compileError } = compileHere(batch.module);
            // Code a program is running, moved to this module: not compiled between its frames.
            // Of the regions it asked for, those that were formed again are fewer.
            const ahead = data.ahead !== undefined && compiled !== null && layout.placed === true
                ? aheadHere(compiled, workspace.memory, layout, features,
                    data.ahead.slice(0, batch.rows.count)) : {};
            // Those of its functions a first call would be felt of: the engine's thread asks for
            // each apart (`publishCompiled`), so what is small does not wait for them here.
            const waits = firstCallsOf(batch.bodies ?? [], ahead.compiledAhead === undefined
                ? [] : data.ahead ?? [], options.firstCallBytes ?? FIRST_CALL_BYTES);
            const packAt = performance.now();
            // What the engine stores the module under, and as: hashing and
            // compressing its megabytes there held the thread some twenty
            // milliseconds a megabyte.
            if (typeof storeVersion === 'number')
            {
                batch.digest = moduleDigest(batch.module);
                batch.packed = packRegion({ module: batch.module, labels: [], cut: [],
                    entryTop: 0, instructions: 0 }, storeVersion, true);
                if (frames)
                {
                    const { length, write } = framing(batch.packed);
                    write(batch.framed = take(length));
                }
            }
            const record = writeAnswer(words, batch);
            const busyMs = performance.now() - started;
            // The parts of `busyMs` the batch does not time itself (its emitting
            // and encoding are `emitMs` and `encodeMs`).
            const compileMs = packAt - compileAt;
            const packMs = started + busyMs - packAt;
            send({ id, record, compiled, compileError, ...ahead, ...waits, busyMs, compileMs,
                packMs, ...formed === null ? {}
                    : { formed: { rows: writeFirsts(formed.firsts), stops: formed.stops } },
                ...rust === null ? {} : { emitters: rust.take() },
                made: { needed: room.needed, own: room.own, short: room.short } },
            transferOf(batch));
            if (loan)
            {
                loan.add(WORKED, Math.round(busyMs * 10));
                loan.add(REGIONS, batch.rows.count);
                loan.store(BEGAN, 0);
            }
        }
        catch (e){
            if (loan)
            {
                loan.add(WORKED, Math.round((performance.now() - started) * 10));
                loan.store(BEGAN, 0);
            }
            rust?.rust.narrow();
            const message = e instanceof Error ? e.message : String(e);
            send({ id, batch: null, message: message.slice(0, 160) }, []);
        }
        ring();
    };
}

/** @type {WeakMap<MessagePort, {loan: Loan, serve: ReturnType<typeof connection>}>} */
const borrowers = new WeakMap();

/** @this {MessagePort} @param {MessageEvent} event */
function receive(event){
    const borrower = borrowers.get(this);
    if (!borrower || borrower.loan.load(STATE) !== SERVING)
    {
        return;
    }
    if (event.data?.done === true)
    {
        borrower.loan.store(STATE, FORGET);
        borrower.loan.wake(STATE);
        return;
    }
    borrower.serve(event.data);
}

/**
 * The pool transfers only a native port and the place of its Cellar words.
 * The run revokes a dead process's loan there even if the transfer is still
 * on its way. A normal recall leaves the last batch to finish first.
 *
 * @param {Emitting} emitting @param {MessagePort} port @param {Place} place
 */
async function receivePort(emitting, port, place){
    const loan = openWords(place);
    const serve = connection(emitting,
        (message, transfer)=>port.postMessage(message, transfer), loan);
    borrowers.set(port, { loan, serve });
    port.onmessage = receive;
    try
    {
        await loan.waitAsync(STATE, SERVING);
    }
    finally
    {
        // A queued callback must never touch a place after the run reuses it.
        borrowers.delete(port);
        port.onmessage = null;
        port.close();
        loan.store(STATE, RETURNED);
    }
}

/** @param {Emitting} emitting @param {(message: any, transfer: any[]) => void} send */
function scopeHandler(emitting, send){
    const own = connection(emitting, send);
    return (/** @type {any} */ data)=>{
        if (data?.type === 'translator-port')
        {
            return receivePort(emitting, data.port, data.place);
        }
        if (data?.type === RUST_GIVEN)
        {
            takeRustEmitter(data.module);
            return;
        }
        own(data);
    };
}

/**
 * How a translator emits: `emitRegion` and `beginModule`, for its batches; `load`, the emitter in
 * Rust, where its runtime gave it a place, and `first`, told of it and the batch's room; how it
 * forms what the Rust leaves, at first and again; and how it scans images.
 */
/** @typedef {{ emitRegion: import('./emit-jobs.js').EmitRegion,
 *     relinkForming: import('./emit-jobs.js').RelinkForming,
 *     firstForming: import('./first-forming.js').FirstForming | null,
 *     scanJobs: typeof import('./scan-job.js').createScanJobs | null,
 *     load: () => Promise<Pick<typeof import('../emit-rust-told.js'), 'rustEmitter'>>,
 *     beginModule: import('./emit-jobs.js').BeginModule,
 *     first: (rust: ReturnType<typeof import('../emit-rust-told.js').rustEmitter> | null,
 *         room: ReturnType<typeof piecesOf>) => void }} Emitting */

/** Serves this thread's runtime, or those a pool lends it to. @param {Emitting} emitting */
export async function translate(emitting){
    if (typeof self !== 'undefined' && typeof (/** @type {any} */ (self)).postMessage === 'function')
    {
        const scope = /** @type {any} */ (self);
        const handle = scopeHandler(emitting,
            (message, transfer)=>scope.postMessage(message, transfer));
        scope.onmessage = (/** @type {{ data: any }} */ event)=>handle(event.data);
    }
    else
    {
        const { parentPort } = await import('node:worker_threads');
        const handle = scopeHandler(emitting, (message, transfer)=>
            /** @type {any} */ (parentPort).postMessage(message, transfer));
        parentPort?.on('message', handle);
    }
}
