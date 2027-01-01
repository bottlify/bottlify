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

import { bufferReaching, openWords } from '@bottlify/cellar';
import { answerBell } from './answer-bell.js';
import { bytesAt } from './kept-view.js';
import { Pieces, namedRanges, piecesOf, rangesNamed } from './batch-pieces.js';
import { LENT_WORDS, LENT_WORDS_BYTES, rangesFrom } from './lent-ranges.js';
import { batchOf, batchWords, isBatch, readRequest, transferOf, writeAnswer }
    from './batch-record.js';
import { atWorkspaceEnd, placeWorkerWorkspace } from '../emit/workspace.js';
import { RUST_GIVEN, loadRustEmitter, takeRustEmitter } from '../emit-rust-file.js';
import { moduleDigest, packRegion } from './cache.js';
import { storedIn } from './stored-functions.js';
import { framing } from './record-frame.js';
import { relinkBatchBy } from './emit-jobs.js';
import { formBatchBy } from './first-batch.js';
import { readJobs, writeFirsts } from './first-rows.js';
import { FIRST_CALL_BYTES, firstCallsOf, noFirstCalls } from './compiled-ahead.js';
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
 * What an engine's thread wants of a stored batch: its record's name, the exports of the
 * regions, and what its cuts have cost (`cutWorth`).
 * @typedef {{ name: string, names: string[], spent: number }} StoredWanted
 */
/** The module made of it: where its bytes lie in what was lent (`namedRanges`), or in an array of
 * its own; `cut` where it is not the whole batch, their `length`, and the batch's `bytes`.
 * @typedef {{ module: Uint8Array | number[], cut: boolean, length: number, bytes: number }}
 *     StoredMade
 */
/**
 * @param {ReturnType<typeof storedIn>} stored @param {StoredWanted} from
 * @param {ReturnType<typeof piecesOf>} room  where the bytes go back in
 * @returns {{ made?: StoredMade }}
 */
function storedHere(stored, { name, names, spent }, room){
    const batch = stored.module(name);
    if (batch === null)
    {
        return {};
    }
    let cut;
    try
    {
        cut = cutWorth(batch, new Set(names), spent);
    }
    catch {
        // Bytes of no module: the engine's thread reads it, finds so and has it let go.
        return {};
    }
    const bytes = cut ?? batch;
    const module = room.take(bytes.length);
    module.set(bytes);
    const own = module.buffer instanceof ArrayBuffer;
    return { made: { module: own ? module : /** @type {number[]} */ (namedRanges([module])),
        cut: cut !== null, length: bytes.length, bytes: batch.length } };
}

/** Puts the regions formed here past those a batch's request named.
 * @param {ReturnType<typeof readRequest>['relink']} asked
 * @param {ReturnType<typeof formBatchBy>} formed */
function addFormed(asked, { jobs, pages }){
    const { ram } = asked;
    asked.jobs = asked.jobs.length === 0 ? jobs : [...asked.jobs, ...jobs];
    if (ram)
    {
        ram.pages = ram.pages.length === 0 ? pages : [...new Set([...ram.pages, ...pages])];
    }
}

/** @type {never[]} */
const NONE = [];
/** The bytes of a module, which one made in place says by where they lie (`ModulePlace`).
 * @param {Uint8Array} module */
const viewOf = ({ buffer, byteOffset, length })=>bytesAt(buffer, byteOffset, length);
/** What the last batch leaves to first calls. */
const CALLS = noFirstCalls();
/** What the last batch was asked to form, and what came of it.
 * @type {Parameters<typeof formBatchBy>[1]} */
const ASKED = { jobs: NONE, ram: /** @type {any} */ (null), around: /** @type {any} */ (null),
    form: {}, former: null };
atWorkspaceEnd(()=>{
    // They name the run's memory, which would live as long as the thread.
    ASKED.ram = ASKED.around = /** @type {any} */ (null);
    ASKED.former = null;
    ASKED.form = {};
});
/** @type {NonNullable<import('./batch-record.js').Answer['formed']>} */
const CAME = { rows: /** @type {any} */ (null), stops: { unrun: 0, held: 0 } };

/** @param {import('./batch-record.js').First} first @param {any} form
 * @param {Parameters<typeof formBatchBy>[1]['former']} former */
function firstAsked(first, form, former){
    ASKED.jobs = readJobs(first.jobs, first.count);
    ASKED.ram = first.ram;
    ASKED.around = first.around;
    ASKED.form = form;
    ASKED.former = former;
    return ASKED;
}

/** @param {import('./first-batch.js').Formed} formed */
function cameOf({ firsts, stops }){
    CAME.rows = writeFirsts(firsts);
    CAME.stops = stops;
    return CAME;
}

/**
 * A lent worker can serve several runtimes. Only the active batch may use
 * this thread's tables, and each connection owns its cache reader and clock.
 * @param {Emitting} emitting @param {(message: any, transfer: any[]) => void} send
 * @param {Loan | null} [loan]
 */
export function connection(emitting, send, loan = null){
    /** The stored functions of a relink, where the store's records lie in the run's cache.
     * @type {ReturnType<typeof storedIn> | undefined} */
    let stored;
    /** @type {import('./batch-record.js').RecordWords | null} */
    let words = null;
    /** Where the batch under way makes its module and the functions it hands over. */
    const room = new Pieces();
    /** @param {number} length */
    const take = length=>room.take(length);
    /** @type {any} */
    let setup;
    const progress = loan && loan.place.count > JOB ? loan.view.subarray(JOB, JOB + 1) : undefined;
    /** @type {Int32Array | undefined} */
    let job;
    let current = 0, next = 0, interval = 0;
    /** How many jobs the batch named, and by those formed past them which each is. */
    let named = 0, order = /** @type {number[] | null} */ (null);
    /** Job numbers increase within a batch. A long job must still time out.
     * @param {number} index */
    const began = index=>{
        if (job)
        {
            // The runtime looks there itself (`translateStep`): no clock is read, nothing sent.
            Atomics.store(job, 0, index + 1);
        }
        else if (performance.now() >= next)
        {
            send({ id: current, alive: index }, []);
            next = performance.now() + interval;
        }
    };
    const forming = (/** @type {number} */ index)=>began(named + index);
    const emits = (/** @type {number} */ index)=>began(order === null || index < named ? index
        : named + order[index - named]);
    /** A range more for the module being made. @param {number} bytes */
    const lend = bytes=>{
        const at = workspace === null ? 0 : ranges?.lent(bytes) ?? 0;
        return at === 0 ? null : new Uint8Array(bufferReaching(
            /** @type {{ memory: WebAssembly.Memory }} */ (workspace).memory, at + bytes), at,
        bytes);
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
    /** Holds the Rust to the JavaScript (`checkEmitter`). */
    const check = emitting.check?.() ?? null;
    /** After an answer is posted. */
    let ring = ()=>{};
    /** The last batch's. @type {import('./batch-record.js').Answer} */
    const answer = { id: 0, batch: /** @type {any} */ (null), large: undefined,
        firstCalls: undefined, busyMs: 0, packMs: 0, formed: undefined, emitters: undefined,
        made: undefined };
    /** Forms, emits and packs a batch, and answers. @param {import('./batch-record.js').Sent} sent */
    const serveBatch = sent=>{
        // The whole of what the batch held this worker for, forming a relink and
        // compiling included: how busy the worker is, which its parts do not say.
        const started = performance.now();
        if (loan)
        {
            // The low word of the shared clock, with zero reserved for idle.
            loan.store(BEGAN, (Math.floor(performance.timeOrigin + started) | 0) || 1);
        }
        const id = current = batchOf(sent);
        const { layout, features, options } = setup;
        next = job ? started + interval : 0;
        options.progress = emits;
        options.room = take;
        options.kept = true;
        try
        {
            if (!workspace || words === null)
            {
                throw new Error('cork: no workspace for this translator');
            }
            const { form } = setup;
            emitting.here === true
                || placeWorkerWorkspace(workspace.memory, workspace.at, workspace.bytes);
            // Before the first table is taken, which lies where it is written.
            const asked = readRequest(words, sent, form, workspace.memory,
                rust === null ? undefined : rust.rust.exports.memory_pages() >>> 0);
            const { relink, first, storeVersion } = asked;
            options.checkReads = asked.options.checkReads;
            options.flat = asked.options.flat;
            options.looseStacks = asked.options.looseStacks;
            room.begin(asked.room, asked.keeps, lend);
            emitting.first(rust, room);
            const forms = rust?.forms ? rust : null;
            named = relink.jobs.length;
            const formed = first === undefined ? null
                : formBatchBy(emitting.firstForming, firstAsked(first, form,
                    forms?.former ?? null), forming);
            order = formed?.from ?? null;
            formed !== null && addFormed(relink, formed);
            check?.made(relink, layout, features, options);
            // One with jobs of its own reads them anew.
            const batch = relinkBatchBy(emitting, relink, layout, features, options,
                stored, named === 0 ? formed?.over : undefined, forms);
            if (check !== null)
            {
                check.held(relink, batch, options);
                send({ id, checked: check.take() }, []);
            }
            // Before the answer, with which what was lent goes back.
            rust?.rust.narrow();
            // Its bytes alone go back: a module made here is this thread's too, whole with its
            // machine code, until this thread collects, which it seldom does in a scene that
            // stands. Those of its functions a first call would be felt of are said: the engine's
            // thread asks for each apart (`publishCompiled`), past those it asks for at once.
            const { large, firstCalls } = firstCallsOf(
                /** @type {import('./compiled-ahead.js').Bodies} */ (batch.bodies),
                asked.ahead ?? NONE, options.firstCallBytes ?? FIRST_CALL_BYTES, CALLS);
            // Where nothing is packed no clock is read for it.
            const packAt = storeVersion === undefined ? 0 : performance.now();
            // What the engine stores the module under, and as: hashing and
            // compressing its megabytes there held the thread some twenty
            // milliseconds a megabyte.
            if (storeVersion !== undefined)
            {
                batch.module = viewOf(batch.module);
                batch.digest = moduleDigest(batch.module);
                batch.packed = packRegion({ module: batch.module, labels: [], cut: [],
                    entryTop: 0, instructions: 0 }, storeVersion, true);
                if (asked.frames)
                {
                    const { length, write } = framing(batch.packed);
                    write(batch.framed = take(length));
                }
            }
            const busyMs = performance.now() - started;
            // The part of `busyMs` the batch does not time itself (its emitting and encoding are
            // `emitMs` and `encodeMs`).
            const packMs = storeVersion === undefined ? 0 : started + busyMs - packAt;
            answer.id = id;
            answer.batch = batch;
            answer.large = large;
            answer.firstCalls = firstCalls;
            answer.busyMs = busyMs;
            answer.packMs = packMs;
            answer.formed = formed === null ? undefined : cameOf(formed);
            answer.emitters = rust?.take();
            answer.made = room;
            send(writeAnswer(words, answer), transferOf(batch));
            room.end();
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
    /** A batch, or what a translator is told and asked beside them.
     * @param {{ ready?: boolean, setup?: any, current?: Int32Array,
     *     doorbell?: any, compile?: number, ahead?: string[],
     *     from?: StoredWanted, room?: number[] | null,
     *     workspace?: { memory: WebAssembly.Memory, at: number, bytes: number } | null,
     *     rust?: import('./emitters.js').RustPlace,
     *     stored?: import('@bottlify/cellar').SharedIndex | null }} data
     */
    return data=>{
        if (isBatch(data))
        {
            serveBatch(/** @type {any} */ (data));
            return;
        }
        if (data?.ready === true)
        {
            // The range of the run's memory its runtime took for this worker's
            // translations: placed at each of its batches, as a lent worker serves others.
            workspace = data.workspace ?? null;
            setup = data.setup;
            words = batchWords(workspace);
            job = progress ?? data.current;
            interval = Math.min(250, (setup?.inFlightMs ?? 1000) / 4);
            stored = data.stored ? storedIn(data.stored) : undefined;
            ring = answerBell(data.doorbell);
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
                const module = await loadRustEmitter(asked.wide);
                const own = asked.bytes - LENT_WORDS_BYTES;
                ranges = rangesFrom(new Int32Array(bufferReaching(memory, asked.at + asked.bytes),
                    asked.at + own, LENT_WORDS), ask=>{
                    send({ id: current, ...ask }, []);
                    ring();
                });
                rust = rustEmitter(memory, asked.at, module, { ...asked, room: own,
                    lend: ranges.lent, timings: setup.options.timings === true });
            }).then(()=>loaded(), e=>loaded(String(e).slice(0, 200)));
            return;
        }
        if (data.from !== undefined)
        {
            const found = workspace === null || stored === undefined ? {}
                : storedHere(stored, data.from,
                    piecesOf(rangesNamed(data.room ?? null, workspace.memory)));
            const module = found.made?.module;
            send({ compile: data.compile, ...found },
                module instanceof Uint8Array ? [module.buffer] : []);
            ring();
            return;
        }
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
            takeRustEmitter(data.module, data.wide === true);
            return;
        }
        own(data);
    };
}

/**
 * How a translator emits: `emitRegion` and `beginModule`, for its batches; `load`, the emitter in
 * Rust, where its runtime gave it a place, and `first`, told of it and the batch's room; and how
 * it forms what the Rust leaves, at first and again. `here`: on the thread that runs the program,
 * whose own tables it uses (`translator-here.js`).
 */
/** @typedef {{ here?: boolean, emitRegion: import('./emit-jobs.js').EmitRegion,
 *     relinkForming: import('./emit-jobs.js').RelinkForming,
 *     firstForming: import('./first-forming.js').FirstForming | null,
 *     load: () => Promise<Pick<typeof import('../emit-rust-told.js'), 'rustEmitter'>>,
 *     beginModule: import('./emit-jobs.js').BeginModule,
 *     check?: typeof import('./emitter-check.js').emitterCheck,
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
