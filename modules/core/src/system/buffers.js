/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Every ArrayBuffer, SharedArrayBuffer and wasm memory of a megabyte or more
 * this thread made, with its owner: an instrument for a run under observation
 * (`AppOptions.watchBuffers`), off otherwise, and then nothing is recorded.
 *
 * A creation site names itself through `ownedBuffer` / `ownedMemory`, or
 * `noteBuffer` for one another library made (Cellar's segments, cork's
 * memory): its layer, its purpose, and the run account's kind its bytes are
 * counted under, if any (`cache/account.js`). While watched, the buffer
 * constructors, wasm memory and the copies `slice` makes are also watched in
 * this thread, so one made by a site that does not name itself is listed
 * too, as unnamed, with where it was made: the list is every buffer, the
 * names say how far the naming got. Each is held weakly - one collected
 * leaves the list.
 *
 * A buffer the platform makes - a body read whole, a stream's chunk - goes
 * through no constructor of ours and is seldom a megabyte; those are counted
 * whatever their size, with the most there was at once (`PlatformBuffers`).
 *
 * Each thread keeps its own (`realm`): the engine's diagnostics carry its own
 * and the graphics worker's (`buffers` table), each process worker its own.
 */

/** The smallest buffer listed unless the watch asks for smaller: a megabyte. */
export const LISTED_BYTES = 0x100000;

/** The smallest buffer this thread lists (`watchBuffers`). */
let listedBytes = LISTED_BYTES;

/**
 * The smallest buffer `AppOptions.watchBuffers` asks to list, in bytes: true for a
 * megabyte, a number for itself; 0 where buffers are not watched.
 *
 * @param {boolean | number | undefined} option
 */
export function listedFrom(option){
    return option === true ? LISTED_BYTES
        : typeof option === 'number' && option > 0 ? option : 0;
}

/**
 * Who holds a buffer and for what.
 *
 * @typedef {Object} BufferOwner
 * @property {string} layer    the layer or module, `graphics`, `cpu`, `cellar`
 * @property {string} purpose  what it holds, `guest memory`, `lend stash`
 * @property {string} [kind]   the run account's kind its bytes are counted under
 */

/**
 * One buffer listed.
 *
 * @typedef {Object} ListedBuffer
 * @property {string} realm
 * @property {string} layer
 * @property {string} purpose
 * @property {string | null} kind
 * @property {number} bytes      its length now (a wasm memory's grows)
 * @property {boolean} shared
 * @property {boolean} named     made through the helpers, not caught by the watch
 * @property {string} [site]     an unnamed one's creation frame
 */

/**
 * @typedef {{ ref: WeakRef<object>, owner: BufferOwner, shared: boolean,
 *     named: boolean, site?: string }} Entry
 */

/**
 * What the platform made for one thread since it was watched. `held` is what
 * the collector has not taken yet, which is what the tab pays for.
 *
 * @typedef {{ realm: string, made: number, bytes: number, held: number, peak: number }}
 *     PlatformBuffers
 */

/** @typedef {{ listed: ListedBuffer[], platform: PlatformBuffers[] }} ThreadBuffers */

/** @type {Set<Entry>} */
const entries = new Set();
/** @type {PlatformBuffers} */
let platform = { realm: '', made: 0, bytes: 0, held: 0, peak: 0 };
/**
 * Counts a buffer the platform made out as it is collected, the watch's own.
 * @type {FinalizationRegistry<number> | null}
 */
let collected = null;
/**
 * Buffers another library holds and lists when asked (Cellar's keeper's
 * memory), each with its owner.
 *
 * @type {Set<{ owner: BufferOwner, list: () => Iterable<ArrayBufferLike | null> }>}
 */
const holders = new Set();
/**
 * Where a package core does not import (cork) finds the helpers while a
 * thread is watched: `globalThis[BUFFERS_KEY]?.note(owner, buffer)`.
 */
export const BUFFERS_KEY = Symbol.for('bottlify.buffers');
/**
 * Where a test's copy guard (tools/lib/copy-guard.mjs) is told which memories
 * hold the program's bytes: `globalThis[GUEST_KEY]?.mark(made)`. Nothing is
 * there in a run, so marking costs one lookup.
 */
export const GUEST_KEY = Symbol.for('bottlify.guest');

/** The kinds of memory whose bytes are the program's: a copy of them is one the guard counts. */
const GUEST_KINDS = new Set(['guest', 'cache']);

/**
 * A memory or buffer that holds the program's bytes, told to the copy guard
 * when one is watching.
 *
 * @template {ArrayBufferLike | WebAssembly.Memory} T
 * @param {T} made
 * @returns {T}
 */
export function markGuest(made){
    /** @type {any} */ (globalThis)[GUEST_KEY]?.mark(made);
    return made;
}
/** @type {{ realm: string, restore: (() => void) | null }} */
const state = { realm: '', restore: null };
/** How deep a named creation is: the constructors it calls are not listed again. */
let naming = 0;

/** Whether this thread's buffers are being listed. */
export const watchingBuffers = ()=>state.restore !== null;

/** @param {object} made @returns {number} */
const lengthOf = made=>(made instanceof WebAssembly.Memory ? made.buffer.byteLength
    : /** @type {ArrayBufferLike} */ (made).byteLength);

/** @param {object} made @returns {boolean} */
const isShared = made=>{
    const buffer = made instanceof WebAssembly.Memory ? made.buffer : made;
    return typeof SharedArrayBuffer === 'function' && buffer instanceof SharedArrayBuffer;
};

/** @param {object} made @param {BufferOwner} owner @param {boolean} named @param {string} [site] */
const record = (made, owner, named, site)=>{
    if (!watchingBuffers() || lengthOf(made) < listedBytes
        && !(made instanceof WebAssembly.Memory))
    {
        return;
    }
    entries.add({ ref: new WeakRef(made), owner, shared: isShared(made), named,
        ...site === undefined ? {} : { site } });
};

/**
 * The frame that made a buffer, past this file's own.
 *
 * @returns {string}
 */
const creationSite = ()=>{
    const lines = String(new Error().stack ?? '').split('\n').slice(1);
    const outside = lines.find(line=>!line.includes('buffers.js') && line.trim() !== '');
    return outside === undefined ? 'unknown' : outside.trim().replace(/^at /, '');
};

/** @param {string} site @returns {BufferOwner} */
const unnamedOwner = site=>{
    // The layer from the path where it says one (a build's chunks do not).
    const layer = /layers\/([a-z0-9-]+)\//.exec(site)?.[1]
        ?? /src\/([a-z0-9-]+)[./]/.exec(site)?.[1] ?? 'unnamed';
    return { layer, purpose: 'unnamed' };
};

/**
 * A buffer of `bytes` made for its owner.
 *
 * @param {BufferOwner} owner
 * @param {number} bytes
 * @param {{ shared?: boolean }} [shape]
 * @returns {ArrayBuffer | SharedArrayBuffer}
 */
export function ownedBuffer(owner, bytes, { shared = false } = {}){
    naming++;
    try
    {
        const made = shared ? new SharedArrayBuffer(bytes) : new ArrayBuffer(bytes);
        record(made, owner, true);
        return made;
    }
    finally
    {
        naming--;
    }
}

/**
 * A wasm memory made for its owner.
 *
 * @param {BufferOwner} owner
 * @param {WebAssembly.MemoryDescriptor} descriptor
 * @returns {WebAssembly.Memory}
 */
export function ownedMemory(owner, descriptor){
    naming++;
    try
    {
        let made;
        try
        {
            made = new WebAssembly.Memory(descriptor);
        }
        catch (e){
            // What was asked is half of why a browser refused it (an iPhone's
            // Safari: "Out of memory" alone).
            const mib = (/** @type {number | undefined} */ pages)=>(pages === undefined ? 'none'
                : `${pages / 16} MiB`);
            /** @type {any} */ (e).message = `${/** @type {any} */ (e).message} - ${owner.purpose}:`
                + ` initial ${mib(descriptor.initial)}, maximum ${mib(descriptor.maximum)},`
                + ` ${descriptor.shared ? 'shared' : 'not shared'}`;
            throw e;
        }
        record(made, owner, true);
        if (GUEST_KINDS.has(owner.kind ?? ''))
        {
            markGuest(made);
        }
        return made;
    }
    finally
    {
        naming--;
    }
}

/**
 * A buffer the platform made, counted, and listed as any other where it is large.
 *
 * @param {unknown} made  a body read whole, or a chunk
 * @param {string} from  what made it
 * @param {string} site
 */
const countPlatform = (made, from, site)=>{
    const buffer = ArrayBuffer.isView(made) ? made.buffer : made;
    if (!(buffer instanceof ArrayBuffer))
    {
        return;
    }
    const bytes = buffer.byteLength;
    platform.made++;
    platform.bytes += bytes;
    platform.held += bytes;
    platform.peak = Math.max(platform.peak, platform.held);
    collected?.register(buffer, bytes);
    record(buffer, { ...unnamedOwner(site), purpose: from }, false, site);
};

/**
 * A buffer or wasm memory another library made, named for the list: listed
 * once however often it is noted.
 *
 * @template {ArrayBufferLike | WebAssembly.Memory} T
 * @param {BufferOwner} owner
 * @param {T} made
 * @returns {T}
 */
export function noteBuffer(owner, made){
    if (!watchingBuffers())
    {
        return made;
    }
    for (const entry of entries)
    {
        if (entry.ref.deref() === made)
        {
            // Caught unnamed first (it was made in this thread): named now.
            entries.delete(entry);
        }
    }
    record(made, owner, true);
    return made;
}

/**
 * Buffers a library makes and lets go of inside itself, listed by `list`
 * each time the list is read, under `owner`. Returns a stop.
 *
 * @param {BufferOwner} owner
 * @param {() => Iterable<ArrayBufferLike | null>} list
 * @returns {() => void}
 */
export function heldBuffers(owner, list){
    const holder = { owner, list };
    holders.add(holder);
    return ()=>void holders.delete(holder);
}

/** The typed array constructors whose length argument makes a buffer. */
const TYPED = ['Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array',
    'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array', 'BigInt64Array',
    'BigUint64Array'];

/**
 * Starts listing this thread's buffers, under `realm`'s name: the named ones
 * from now on, and every other one made from now on, caught at its
 * constructor. Returns a stop, which puts the constructors back and forgets
 * the list.
 *
 * @param {string} realm @param {number} [smallest]  the smallest buffer listed, in bytes
 * @returns {() => void}
 */
export function watchBuffers(realm, smallest = LISTED_BYTES){
    // Watched already: the thread keeps the name it was first given.
    if (state.restore)
    {
        return state.restore;
    }
    listedBytes = smallest;
    /** @type {(() => void)[]} */
    const undo = [];
    const scope = /** @type {Record<string, any>} */ (globalThis);
    /**
     * @param {Record<string, any>} holder @param {string} name
     * @param {(made: any, args: any[]) => object | null} bufferOf
     */
    const watchConstructor = (holder, name, bufferOf)=>{
        const original = holder[name];
        if (typeof original !== 'function')
        {
            return;
        }
        holder[name] = new Proxy(original, {
            construct(target, args, newTarget){
                // The class itself when constructed through its watch, so the
                // instance is the plain class's, its prototype included.
                const made = Reflect.construct(target, args,
                    newTarget === holder[name] ? target : newTarget);
                if (naming === 0)
                {
                    const buffer = bufferOf(made, args);
                    if (buffer !== null && (buffer instanceof WebAssembly.Memory
                        || lengthOf(buffer) >= listedBytes))
                    {
                        const site = creationSite();
                        record(buffer, unnamedOwner(site), false, site);
                    }
                }
                return made;
            },
        });
        undo.push(()=>{
            holder[name] = original;
        });
    };
    /**
     * @param {any} prototype @param {string} what
     */
    const watchSlice = (prototype, what)=>{
        const original = prototype?.slice;
        if (typeof original !== 'function')
        {
            return;
        }
        prototype.slice = function slice(/** @type {any[]} */ ...args){
            const made = original.apply(this, args);
            const buffer = made instanceof ArrayBuffer || isShared(made) ? made : made?.buffer;
            if (naming === 0 && buffer && lengthOf(buffer) >= listedBytes)
            {
                const site = creationSite();
                record(buffer, { ...unnamedOwner(site), purpose: `unnamed ${what} copy` }, false,
                    site);
            }
            return made;
        };
        undo.push(()=>{
            prototype.slice = original;
        });
    };
    /**
     * @param {any} prototype @param {string} name  a method that answers a promise
     * @param {(answer: any) => unknown} madeOf  what of its answer the platform made
     */
    const watchPlatform = (prototype, name, madeOf)=>{
        const original = prototype?.[name];
        if (typeof original !== 'function')
        {
            return;
        }
        const from = `${prototype.constructor.name}.${name}`;
        prototype[name] = function platformMade(/** @type {any[]} */ ...args){
            const site = creationSite();
            const answer = original.apply(this, args);
            // Its failure is its caller's.
            answer.then((/** @type {any} */ value)=>countPlatform(madeOf(value), from, site),
                ()=>{});
            return answer;
        };
        undo.push(()=>{
            prototype[name] = original;
        });
    };
    for (const body of [scope.Response, scope.Request, scope.Blob])
    {
        watchPlatform(body?.prototype, 'arrayBuffer', whole=>whole);
        watchPlatform(body?.prototype, 'bytes', whole=>whole);
    }
    // A reader of the caller's own buffer (BYOB) is handed none.
    watchPlatform(scope.ReadableStreamDefaultReader?.prototype, 'read', chunk=>chunk?.value);
    watchConstructor(scope, 'ArrayBuffer', made=>made);
    watchConstructor(scope, 'SharedArrayBuffer', made=>made);
    for (const name of TYPED)
    {
        // Only a length makes a buffer of its own; a view of one does not.
        watchConstructor(scope, name, (made, args)=>(typeof args[0] === 'number'
            || (typeof args[0] === 'object' && args[0] !== null
                && !(args[0] instanceof ArrayBuffer) && !isShared(args[0])) ? made.buffer : null));
    }
    watchConstructor(WebAssembly, 'Memory', made=>made);
    watchSlice(ArrayBuffer.prototype, 'ArrayBuffer');
    if (typeof SharedArrayBuffer === 'function')
    {
        watchSlice(SharedArrayBuffer.prototype, 'SharedArrayBuffer');
    }
    watchSlice(Object.getPrototypeOf(Uint8Array.prototype), 'typed array');
    const keyed = /** @type {Record<symbol, unknown>} */ (/** @type {unknown} */ (globalThis));
    keyed[BUFFERS_KEY] = { note: noteBuffer };
    undo.push(()=>{
        delete keyed[BUFFERS_KEY];
    });
    state.realm = realm;
    const figures = { realm, made: 0, bytes: 0, held: 0, peak: 0 };
    platform = figures;
    collected = new FinalizationRegistry(bytes=>{
        figures.held -= bytes;
    });
    state.restore = ()=>{
        for (const step of undo.reverse())
        {
            step();
        }
        entries.clear();
        collected = null;
        state.restore = null;
        state.realm = '';
    };
    return state.restore;
}

/**
 * The buffers this thread holds of those listed, the largest first.
 *
 * @returns {ListedBuffer[]}
 */
export function buffersListed(){
    if (!watchingBuffers())
    {
        return [];
    }
    // Where the engine was started to expose it (a test of what is held), a
    // buffer nothing holds any more is collected first, so it is not listed
    // as held for the time a collector takes to find it.
    /** @type {any} */ (globalThis).gc?.();
    /** What the holders hold now, by buffer. @type {Map<object, BufferOwner>} */
    const held = new Map();
    for (const holder of holders)
    {
        for (const buffer of holder.list())
        {
            if (buffer)
            {
                held.set(buffer, holder.owner);
            }
        }
    }
    /** @type {ListedBuffer[]} */
    const listed = [];
    for (const [buffer, owner] of held)
    {
        if (lengthOf(buffer) >= listedBytes)
        {
            listed.push({ realm: state.realm, layer: owner.layer, purpose: owner.purpose,
                kind: owner.kind ?? null, bytes: lengthOf(buffer), shared: isShared(buffer),
                named: true });
        }
    }
    for (const entry of entries)
    {
        const made = entry.ref.deref();
        // Listed by its holder already: a memory its holder names by its buffer is
        // the same memory, once.
        if (made !== undefined && (held.has(made)
            || made instanceof WebAssembly.Memory && held.has(made.buffer)))
        {
            continue;
        }
        // A buffer handed to another thread is detached here: no longer this one's.
        if (made === undefined || lengthOf(made) === 0)
        {
            entries.delete(entry);
            continue;
        }
        // A wasm memory is watched from its start, listed once it is large.
        if (lengthOf(made) < listedBytes)
        {
            continue;
        }
        listed.push({ realm: state.realm, layer: entry.owner.layer, purpose: entry.owner.purpose,
            kind: entry.owner.kind ?? null, bytes: lengthOf(made), shared: entry.shared,
            named: entry.named, ...entry.site === undefined ? {} : { site: entry.site } });
    }
    return listed.sort((left, right)=>right.bytes - left.bytes);
}

/** This thread's, as it hands them to another. @returns {ThreadBuffers} */
export const buffersHere = ()=>({ listed: buffersListed(), platform: [{ ...platform }] });

/**
 * The `buffers` diagnostics table: this thread's list with the others' it
 * was handed (the graphics worker's), their sum, how much of it is named, and
 * what the platform made for each thread.
 *
 * @param {ThreadBuffers} [others]
 */
export function buffersTable(others = { listed: [], platform: [] }){
    if (!watchingBuffers() && others.listed.length + others.platform.length === 0)
    {
        return { name: 'buffers', version: '0.1.0', status: 'off',
            metrics: { bytesHeld: {}, watching: false, reason: 'off: the watchBuffers option' } };
    }
    // A worker played in this thread (in node) lists this thread's own again.
    const elsewhere = (/** @type {{ realm: string }} */ one)=>one.realm !== state.realm;
    const across = others.listed.filter(elsewhere);
    const listed = [...buffersListed(), ...across].sort((left, right)=>right.bytes - left.bytes);
    const sum = (/** @type {ListedBuffer[]} */ some)=>some.reduce((total, one)=>total + one.bytes, 0);
    return { name: 'buffers', version: '0.1.0', status: 'ready',
        // A list, not a holder: what it lists is held, and said, by its owners.
        metrics: { bytesHeld: {}, watching: true, bytes: sum(listed),
            unnamedBytes: sum(listed.filter(one=>!one.named)), listed,
            platform: [...watchingBuffers() ? [{ ...platform }] : [],
                ...others.platform.filter(elsewhere)] } };
}

/**
 * The run's buffers over every process's `buffers` table and this thread's
 * own: each thread once, though every process on it lists it.
 *
 * @param {({ name: string, metrics?: any }[] | null | undefined)[]} processTables
 * @returns {ReturnType<typeof buffersTable>}
 */
export function runBuffers(processTables){
    /** @type {Set<string>} */
    const taken = new Set([state.realm]);
    /** @type {ThreadBuffers} */
    const others = { listed: [], platform: [] };
    for (const tables of processTables)
    {
        const metrics = tables?.find(table=>table.name === 'buffers')?.metrics;
        const fresh = (/** @type {{ realm: string }} */ one)=>!taken.has(one.realm);
        const listed = (metrics?.listed ?? []).filter(fresh);
        const made = (metrics?.platform ?? []).filter(fresh);
        others.listed.push(...listed);
        others.platform.push(...made);
        [...listed, ...made].forEach(one=>taken.add(one.realm));
    }
    return buffersTable(others);
}
