/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The translation worker: the runtime forms regions on the engine thread and
 * sends the ones the store did not hold here, so the emitting and encoding
 * happen off the frame thread. The engine thread never waits: it posts a
 * batch and publishes the answer when it arrives, between frames.
 *
 * The worker holds no machine state -- it reads the region the runtime
 * formed, the layout and the host's features out of the message and runs
 * `emitBatch`, the same function the runtime uses when no worker is
 * attached: the whole batch in one module. A region whose emission throws is
 * answered as a failure, so the engine names it in `refused` rather than
 * losing it.
 *
 * The same file runs under a page's `Worker` and Node's `worker_threads`,
 * which differ only in how the scope receives and sends messages.
 */

import { createReader, openDoorbell, openWords } from '@bottlify/cellar';
import { placeWorkerWorkspace } from '../emit/workspace.js';
import { moduleDigest, packRegion } from './cache.js';
import { emitBatch, relinkBatch } from './emit-built.js';
import { keptEmitCache, readingSpace } from './kept.js';

/**
 * The pool reads tenths of a millisecond worked, regions emitted and the
 * current batch's start. Count work in progress when a batch outlasts the
 * sampling window.
 * @typedef {ReturnType<typeof openWords>} Loan
 * @typedef {{ memory: WebAssembly.Memory | SharedArrayBuffer, at: number, count: number }} Place
 */
const WORKED = 0, REGIONS = 1, BEGAN = 2, STATE = 3;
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
 * The buffers an answer hands over, each once: a batch's record lies in its
 * module's buffer (`packRegion` in place), and a buffer named twice makes
 * `postMessage` throw - the answer never went.
 *
 * @param {{ module: Uint8Array, packed?: Uint8Array }} batch
 * @param {{ bytes: Uint8Array }[]} handed
 * @returns {ArrayBuffer[]}
 */
export function transferOf(batch, handed){
    return [...new Set([batch.module.buffer, batch.packed?.buffer,
        ...handed.map(one=>one.bytes.buffer)])].filter(buffer=>buffer instanceof ArrayBuffer);
}

/**
 * One runtime this worker serves: the worker's own scope, when a runtime
 * opened it, or a port a pool handed it, when the pool lends it to a process.
 * Each keeps what its runtime gave: the functions emitted before (the run's
 * cache, and none where the runtime has none),
 * whose layout, features and options key them, and the doorbell to ring once
 * an answer is posted -- an engine thread that is never handed its
 * event loop on a timer hears the answer by it at its next turn, rather than
 * at its next yield.
 *
 * @param {(message: any, transfer: any[]) => void} send
 * @param {Loan | null} [loan]
 */
function connection(send, loan = null){
    /** @type {import('./emit-built.js').EmitCache | undefined} */
    let cache;
    /**
     * The run's cache as this worker reads it, where its runtime joined it:
     * the functions every thread of the run kept, read in place; what this
     * worker keeps goes back with its answer (`readingSpace`).
     * @type {{ reader: import('@bottlify/cellar').Reader,
     *     space: ReturnType<typeof readingSpace> } | null}
     */
    let kept = null;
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
    /**
     * A batch of formed regions (`jobs`), or a relink of running ones (`relink`:
     * formed here again from a copy of their pages); with `storeVersion`, the
     * module is to be stored, and is answered digested and packed for it.
     * @param {{ id: number, jobs?: { region: any, entryTop: number }[], relink?: any,
     *     layout: any, features: any, options: any, ready?: boolean,
     *     doorbell?: any, storeVersion?: number,
     *     workspace?: { memory: WebAssembly.Memory, at: number, bytes: number } | null,
     *     kept?: { shared: import('@bottlify/cellar').SharedIndex, prefix: string } | null }} data
     */
    return data=>{
        if (data?.ready === true)
        {
            const given = data.doorbell;
            // The range of the run's memory its runtime took for this worker's
            // translations: placed at each of its batches, as a lent worker serves others.
            workspace = data.workspace ?? null;
            // Joined to the run's cache where its runtime keeps its functions there.
            if (data.kept)
            {
                const { shared, prefix } = data.kept;
                // A reader that asks the keeper nothing: it reads, and its
                // runtime's thread writes.
                const reader = createReader({ shared,
                    keeper: { ownThread: false, reserve: ()=>false, raise: ()=>false,
                        raiseLater(){}, drop(){} } });
                const space = readingSpace((name, read)=>reader.with(prefix + name, read),
                    name=>reader.look(prefix + name));
                kept = { reader, space };
                cache = keptEmitCache(space);
            }
            doorbell = given ? {
                posted: new Int32Array(given.posted.buffer), postedAt: given.posted.index,
                bell: openDoorbell(given.bell),
            } : null;
            // Loaded: the runtime sends batches from here on.
            send({ ready: true }, []);
            ring();
            return;
        }
        const { id, jobs, relink, layout, features, options, storeVersion } = data;
        // The whole of what the batch held this worker for, forming a relink and
        // compiling included: how busy the worker is, which its parts do not say.
        const started = performance.now();
        if (loan)
        {
            // The low word of the shared clock, with zero reserved for idle.
            loan.store(BEGAN, (Math.floor(performance.timeOrigin + started) | 0) || 1);
        }
        // A word before each region: the runtime gives up a batch only when its
        // worker has said nothing for long, and knows the region it stopped at.
        const telling = { ...options, progress: (/** @type {number} */ index)=>
            send({ id, alive: index }, []) };
        const hitsBefore = cache?.hits ?? 0;
        try
        {
            if (workspace !== null)
            {
                placeWorkerWorkspace(workspace.memory, workspace.at, workspace.bytes);
            }
            const batch = relink
                ? relinkBatch(relink, layout, features, telling, cache)
                : emitBatch(jobs ?? [], layout, features, telling, cache);
            // Compiled here too: a WebAssembly.Module travels in the message
            // (structured clone shares the compiled code), so the engine thread
            // only instantiates -- the compile was most of its cost on a loading
            // phase.
            const compileAt = performance.now();
            const { compiled, compileError } = compileHere(batch.module);
            const packAt = performance.now();
            // What the engine stores the module under, and as: hashing and
            // copying its megabytes there held the thread a few milliseconds
            // an answer.
            if (typeof storeVersion === 'number')
            {
                batch.digest = moduleDigest(batch.module);
                batch.packed = packRegion({ module: batch.module, labels: [], cut: [],
                    entryTop: 0, instructions: 0 }, storeVersion, true);
            }
            const busyMs = performance.now() - started;
            // The parts of `busyMs` the batch does not time itself (its emitting
            // and encoding are `emitMs` and `encodeMs`).
            const compileMs = packAt - compileAt;
            const packMs = started + busyMs - packAt;
            if (loan)
            {
                loan.add(WORKED, Math.round(busyMs * 10));
                loan.add(REGIONS, batch.results.length);
                loan.store(BEGAN, 0);
            }
            // The functions this batch emitted, for the runtime's thread to keep.
            const handed = kept?.space.taken() ?? [];
            send({ id, batch, compiled, ...compileError === undefined ? {} : { compileError },
                busyMs, compileMs, packMs,
                keptHits: (cache?.hits ?? 0) - hitsBefore,
                ...handed.length > 0 ? { kept: handed } : {} }, transferOf(batch, handed));
        }
        catch (e){
            if (loan)
            {
                loan.add(WORKED, Math.round((performance.now() - started) * 10));
                loan.store(BEGAN, 0);
            }
            const message = e instanceof Error ? e.message : String(e);
            send({ id, batch: null, message: message.slice(0, 160) }, []);
        }
        ring();
    };
}

/**
 * The pool transfers only a native port and the place of its Cellar words.
 * The run revokes a dead process's loan there even if the transfer is still
 * on its way. A normal recall leaves the last batch to finish first.
 *
 * @param {MessagePort} port @param {Place} place
 */
async function receivePort(port, place){
    const loan = openWords(place);
    const serve = connection((message, transfer)=>port.postMessage(message, transfer), loan);
    let closed = false;
    port.onmessage = event=>{
        if (closed || loan.load(STATE) !== SERVING)
        {
            return;
        }
        if (event.data?.done === true)
        {
            loan.store(STATE, FORGET);
            loan.wake(STATE);
            return;
        }
        serve(event.data);
    };
    try
    {
        await loan.waitAsync(STATE, SERVING);
    }
    finally
    {
        // A queued callback must never touch a place after the run reuses it.
        closed = true;
        port.onmessage = null;
        port.close();
        loan.store(STATE, RETURNED);
    }
}

/** @param {(message: any, transfer: any[]) => void} send */
function scopeHandler(send){
    const own = connection(send);
    return (/** @type {any} */ data)=>{
        if (data?.type === 'translator-port')
        {
            return receivePort(data.port, data.place);
        }
        own(data);
    };
}

if (typeof self !== 'undefined' && typeof (/** @type {any} */ (self)).postMessage === 'function')
{
    const scope = /** @type {any} */ (self);
    const handle = scopeHandler((message, transfer)=>scope.postMessage(message, transfer));
    scope.onmessage = (/** @type {{ data: any }} */ event)=>handle(event.data);
}
else
{
    const { parentPort } = await import('node:worker_threads');
    const handle = scopeHandler((message, transfer)=>
        /** @type {any} */ (parentPort).postMessage(message, transfer));
    parentPort?.on('message', handle);
}
