/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The run's translation store, across a link: one store
 * for every process of the run, kept by the system's thread, and asked from a
 * process in a worker of its own.
 *
 * It is one because it cannot be several: a directory store holds its records
 * file through a synchronous handle, and a second handle on the same file is
 * refused while the first is open. A process that opened none of its own
 * translated everything on every run, its first one included where every
 * process runs in a worker.
 *
 * A lookup blocks for its answer, as the store's own synchronous read does in
 * the thread that holds it: the translator publishes a batch in the call that
 * formed it when every lookup is answered at once (`getNow`), and a batch's
 * lookups cross together (`getManyNow`), one wait for the batch. A record
 * crosses as it is put and is not waited on. Where the store's records are bodies
 * of the run's cache, which the process reads too (`recordsIn`), a lookup reads
 * them in place there and crosses nothing.
 *
 * A batch's compiled module crosses too, as a message (`hold`): the store's
 * thread keeps it alive for the run (`withHeldModules`), so a process in
 * another worker that compiles the same bytes from the store is handed the
 * code the first one compiled and tiered up: the wasm engine keeps one
 * compiled module for the bytes of any module alive in its process. Without
 * it each process of the run, ngen's `mscorsvw.exe` once an assembly, ran its
 * hot code in the baseline tier again until it tiered up anew. Only where the
 * engine is V8: no other is known to hand a module compiled in one
 * worker to another by its bytes, and there the modules kept would cost up to
 * their cap and pay nothing.
 *
 * The proxy is made for one process (`alone`): cork keeps no compiled modules
 * beside it for other runtimes of its thread (`sharedModuleBytes`) until a
 * child runs beside the process in its worker, which the run starts there only
 * when it has no room for another worker: kept for the process alone, they
 * are heap and wasm no one takes.
 */

import { writeRange } from '../../../system/port.js';
import { neededBy, readsImmediately, reportingWrites, writeInput } from './store-writes.js';
import { runsV8 } from './gc-nudge.js';
import { errorText } from '../../../system/error-text.js';

/** @typedef {import('../engine.js').TranslationStore} TranslationStore */
/** @typedef {{ take: (bytes: number) => boolean, give: (bytes: number) => void }} Charge */
/**
 * Cork's holder of compiled modules for a store and a charge (`sharedModulesOf`).
 * @typedef {(store: object, cap: number, charge: Charge | null) => ({
 *     get: (key: string, now?: number) => { module: WebAssembly.Module, bytes: number }
 *         | undefined, retire: (key: string) => void,
 *     set: (key: string, module: WebAssembly.Module, bytes: number, now?: number) => boolean,
 *     sweep: (now: number, age?: number) => number,
 *     stats: () => Record<'held' | 'bytes' | 'hits' | 'added' | 'dropped', number> } | null)
 * } HolderOf
 */

/**
 * The link's handlers that answer for the run's store.
 *
 * @param {TranslationStore & Partial<Pick<import('./translation-store.js').SeedableStore,
 *     'recorded'>>} store
 */
export function storeHandlers(store){
    return {
        store: {
            /**
             * Every record named, in order: its bytes, or null for none. At
             * once where the store answers so, which a directory store
             * opened and holding its records file does.
             *
             * @param {string[]} keys
             * @returns {(Uint8Array | null)[] | Promise<(Uint8Array | null)[]>}
             */
            getMany(keys){
                const now = keys.map(key=>store.getNow?.(key));
                if (now.every(answer=>answer !== undefined))
                {
                    return /** @type {(Uint8Array | null)[]} */ (now);
                }
                return Promise.all(keys.map((key, i)=>(now[i] === undefined
                    ? store.get(key) : /** @type {Uint8Array | null} */ (now[i]))));
            },
            /** @param {string} key */
            get: key=>store.get(key),
            /** @param {string} key @param {boolean} written */
            recorded: (key, written)=>store.recorded?.(key, written),
            /** @param {string} key @param {Uint8Array} bytes @param {{ needs?: string }} [options] */
            put: (key, bytes, options)=>store.put(key, writeInput(store, 'put', bytes), options),
            /** @param {string} key @param {Uint8Array} bytes */
            append: (key, bytes)=>store.append?.(key, writeInput(store, 'append', bytes)),
            /** @param {string} key */
            touch: key=>store.touch?.(key),
            /** @param {string} key */
            dropModule: key=>store.dropModule?.(key),
        },
    };
}

/** Wasm bytes of batch modules the store's thread keeps alive, as cork's `sharedModuleBytes`. */
export const SHARED_MODULE_BYTES = 256 << 20;

/**
 * Whether a module kept alive in one thread hands its compiled code to another
 * thread compiling the same bytes: V8 keeps one compiled module for the bytes
 * of any module alive in its process; no other engine is known to.
 *
 * @param {string} [agent]  the thread's agent string
 */
function keepsCodeByBytes(agent = globalThis.navigator?.userAgent ?? ''){
    return runsV8(agent);
}

/**
 * The run's store, its batch modules kept alive for the run by the thread that holds it, in
 * the holder cork keeps for the store there (`sharedModulesOf`), paid from the tab's account by
 * `charge` (`runSharedCharge`). Up to `cap` bytes of wasm, those used longest ago going first;
 * one no runtime took for cork's `coldMs` goes by a timer, as no runtime sweeps on this thread
 * and once the program settles no module comes to sweep for the last. The store as it is where
 * the engine hands no code by bytes (`keepsCodeByBytes`), or with a cap of 0.
 *
 * @template {TranslationStore} T
 * @param {T} store @param {number} cap
 * @param {{ holderOf: HolderOf, agent?: string, charge?: Charge | null }} options
 *     `holderOf`, the engine's `sharedModulesOf` (core reaches cork only through the
 *     engine module it loads); `agent`, the thread's agent string; `charge`, what the
 *     modules are paid from
 * @returns {T | (T & { hold: NonNullable<TranslationStore['hold']> })}
 */
export function withHeldModules(store, cap, { holderOf, agent = undefined, charge = null }){
    if (!(cap > 0) || !keepsCodeByBytes(agent))
    {
        return store;
    }
    if (typeof holderOf !== 'function')
    {
        throw new Error('cpu: the engine keeps no holder of compiled modules (sharedModulesOf)');
    }
    // The store's own methods reached through it, whatever made them.
    const kept = Object.create(store);
    const modules = holderOf(kept, cap, charge);
    if (modules === null)
    {
        throw new Error('cpu: the engine made no holder for the modules of the run');
    }
    // Count only immediate releases. Another runtime can still be using the code.
    let retired = 0;
    let timed = false;
    const sweep = ()=>{
        timed = false;
        const next = modules.sweep(performance.now());
        if (next < Infinity)
        {
            timed = true;
            const timer = /** @type {any} */ (setTimeout(sweep, Math.max(1, Math.ceil(next))));
            // Under node it keeps no process alive.
            timer.unref?.();
        }
    };
    return Object.assign(kept, {
        /** @type {NonNullable<TranslationStore['hold']>} */
        hold(key, module, size){
            const now = performance.now();
            // Known: used now, the last to go.
            if (modules.get(key, now) === undefined)
            {
                modules.set(key, module, size, now);
            }
            if (!timed)
            {
                sweep();
            }
        },
        /** @type {NonNullable<TranslationStore['retire']>} */
        retire(key){
            const before = modules.stats().held;
            modules.retire(key);
            retired += before - modules.stats().held;
        },
        /** The modules alone, for who asks in play: the store's own `stats` walks its records. */
        heldModules(){
            const { held, bytes, hits, added, dropped } = modules.stats();
            return { held, bytes, hits, added, dropped, retired };
        },
        stats(){
            const own = store.stats?.();
            const heldModules = kept.heldModules();
            return own && typeof own === 'object' ? { ...own, heldModules } : { heldModules };
        },
    });
}

/**
 * The run's store as a process across a link sees it: made for it (`alone`),
 * and for the children it runs beside itself. It sends the store's thread the
 * modules it compiles only where that thread keeps them for others
 * (`keepsCodeByBytes`).
 *
 * @param {{ ask: (method: string, args: any[]) => any,
 *     call: (method: string, args: any[]) => Promise<any>,
 *     tell: (method: string, args: any[]) => void,
 *     rooms?: Pick<import('@bottlify/cellar').Link, 'buffer' | 'giveBack' | 'tell'>,
 *     post?: (message: { type: 'module', key: string, module: WebAssembly.Module,
 *         bytes: number } | { type: 'retire', key: string }) => void }} link
 *     `ask` blocks for `storeHandlers`' answer, `call` does not, `tell` sends what needs no
 *     answer; `post` sends a message to the store's
 *     thread, which can carry a compiled module
 * @param {string} [agent]  the thread's agent string
 * @param {(ReturnType<typeof import('./translation-store.js').recordsIn>
 *     & Pick<TranslationStore, 'recordIndex'>) | null} [records]
 *     the store's records read in place, where they lie in the run's cache: a lookup then
 *     crosses nothing, and a put sends only its key and status
 * @param {(detail: string) => void} [said]  Reports a failed read or a refused write.
 * @returns {TranslationStore & {
 *     getManyNow: (keys: string[]) => (Uint8Array | null)[] | undefined }}
 */
export function remoteStore(link, agent = undefined, records = null, said = console.error){
    const post = keepsCodeByBytes(agent) ? link.post : undefined;
    let refused = 0;
    /** @param {string} detail */
    const loss = detail=>{
        refused++;
        said(detail);
    };
    /**
     * A relay cannot forward an address from another link: closing that link gives
     * its stash back even during a call. Fill the outgoing link's own room directly.
     *
     * @param {string} method @param {any[]} args
     */
    const send = (method, args)=>{
        const bytes = args[1];
        if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.buffer instanceof ArrayBuffer)
        {
            link.tell(method, args);
            return;
        }
        const { rooms } = link;
        // A full stash answers null. A record bigger than the whole
        // stash is refused before Cellar even looks for a room.
        let room;
        try
        {
            room = rooms?.buffer(bytes.length);
        }
        catch (e){
            if (!(e instanceof RangeError))
            {
                throw e;
            }
            loss(`the translation store refused ${method} ${args[0]}: ${e.message}`);
            return;
        }
        if (!rooms || !room)
        {
            loss(`the translation store refused ${method} ${args[0]}: link stash unavailable`);
            return;
        }
        try
        {
            writeRange(room, 0, bytes);
            args[1] = room;
            rooms.tell('store', method, args);
        }
        catch (e){
            rooms.giveBack(room);
            throw e;
        }
    };
    const write = reportingWrites(send, loss);
    const written = readsImmediately({
        stats: ()=>({ refused }),
        /** @param {string} key @param {Uint8Array} bytes
         * @param {{ needs?: string, framed?: Uint8Array }} [options] */
        put: async(key, bytes, options)=>{
            if (records)
            {
                const kept = records.publish(key, bytes, options?.framed);
                write('recorded', [key, kept]);
                if (!kept)
                {
                    loss(`the translation store did not write ${key}: no cache room`);
                }
                return;
            }
            const needs = neededBy(options);
            write('put', needs === undefined ? [key, bytes] : [key, bytes, needs]);
        },
        /** @param {string} key @param {Uint8Array} bytes */
        append: async(key, bytes)=>{
            write('append', [key, bytes]);
        },
        /** @param {string} key */
        touch: key=>{
            link.tell('touch', [key]);
        },
        /** @param {string} key */
        dropModule: key=>{
            link.tell('dropModule', [key]);
        },
        // A retire goes the way its hold went, so it never overtakes it.
        ...post ? { hold: (/** @type {string} */ key, /** @type {WebAssembly.Module} */
            module, /** @type {number} */ bytes)=>post({ type: 'module', key, module, bytes }),
        retire: (/** @type {string} */ key)=>post({ type: 'retire', key }) }
            : {},
    });
    if (records !== null)
    {
        return { alone: true, ...records, ...written,
            /** @param {string} key @param {number} length */
            roomFor: (key, length)=>{
                const room = records.roomFor(key, length);
                if (!room)
                {
                    // Under way (false) is another writer's, which says how it went.
                    if (room === null)
                    {
                        write('recorded', [key, false]);
                    }
                    return room;
                }
                return { view: room.view, done: (/** @type {boolean} */ wrote)=>{
                    const kept = room.done(wrote);
                    write('recorded', [key, kept]);
                    return kept;
                } };
            },
            getManyNow: keys=>keys.map(records.getNow),
            get: async key=>records.getNow(key) };
    }
    /**
     * @param {string[]} keys
     * @returns {(Uint8Array | null)[] | undefined} undefined where the link cannot answer, and
     *     the translator asks `get`
     */
    const getManyNow = keys=>{
        try
        {
            return link.ask('getMany', [keys]);
        }
        catch {
            return undefined;
        }
    };
    /** @param {string} key @param {unknown} e @returns {null} */
    const unread = (key, e)=>{
        said(`the translation store's record ${key} was not read across the link, its region`
            + ` formed again: ${errorText(e)}`);
        return null;
    };
    return {
        alone: true,
        getManyNow,
        /** @param {string} key */
        getNow: key=>getManyNow([key])?.[0],
        /**
         * The record, as it crossed the link, laid where `fill` gives room for it.
         *
         * @param {string} key
         * @param {(length: number, write: (into: Uint8Array) => void) => boolean} fill
         */
        layRecord: async(key, fill)=>{
            const now = getManyNow([key])?.[0];
            const bytes = now !== undefined ? now
                : await link.call('get', [key]).catch(e=>unread(key, e));
            return bytes === null ? null : fill(bytes.length, into=>into.set(bytes));
        },
        /** @param {string} key */
        get: key=>link.call('get', [key]).catch(e=>unread(key, e)),
        ...written,
    };
}
