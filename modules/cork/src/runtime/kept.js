/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The functions a run's translation emitted, kept as bodies of the run's
 * Cellar cache, so every thread working for the run - its executors, their
 * translation workers - takes what any of them emitted, read where it lies,
 * and a thread that leaves takes nothing with it.
 *
 * One body a function, named by a 64-bit hash of its key (`keptName`), laid
 * out as an entry (`entryOf`). The key itself rules out name collisions.
 * The shape can be checked directly or proved by the inputs that formed
 * it, kept alongside the function in the same loan.
 *
 * A thread keeps through what its host gives it (`KeptSpace`). The thread
 * that holds a reader which may write (a process's) puts the body itself; a
 * thread that only reads (a translation worker, an executor) collects the
 * entries it would have kept and hands them to that thread with its answer,
 * which puts them (`readingSpace`): the run's keeper is one thread's, and a
 * worker never waits on it.
 */

import { FNV_OFFSET, FNV_PRIME, fnv1aStep } from '../hash.js';
import { decodeText } from './text.js';
import { encoder, listBytes, matchNumbers, valueAt, valueBytes } from './values.js';


/** An entry's leading words: its whole length, the key's bytes, the shape's bytes,
 * the body's bytes, the rest's bytes. */
const ENTRY_WORDS = 5;

/**
 * @typedef {Object} KeptFunction  A hit: the region's function and its copies', in module order.
 * @property {[number, number[], number[], number][]} functions  type, locals, hints, body length
 * @property {number} own  which of them is the region's
 * @property {number[]} calls  triples of LEB128 offset, length and function in this group
 * @property {Uint8Array} body  their bodies, one after another
 * @property {{ inputs: import('./emit-built.js').Inputs,
 *     sources: NonNullable<import('../region.js').Region['sources']> }} [formation]
 * @property {any} region  what the emitter answered for the region
 */

/**
 * The run's function cache. Only the owner can fill a reservation directly.
 * @typedef {Object} KeptSpace
 * @property {<T>(name: string, read: (body: Uint8Array) => T) => T | undefined} with
 *     the body read in place inside `read`, never kept past it; undefined on a miss
 * @property {(name: string, bytes: Uint8Array) => boolean} put  a copy kept
 * @property {(name: string, length: number, write: (into: Uint8Array) => void)
 *     => boolean} [fill]  write a reservation directly on the owner's thread
 * @property {(name: string) => 'hot' | 'cold' | null} [look]  where the body is: cold, on the disk
 */

/**
 * The run's cache as a host gives it to cork (`RuntimeSettings.kept`): the
 * space this thread keeps through, and how a translation worker of this
 * thread's is joined to the run's cache to read the same names in place.
 *
 * @typedef {Object} KeptStore
 * @property {KeptSpace} space
 * @property {string} prefix  what the space puts before a name: a reader of
 *     the whole cache reads `prefix + name`
 * @property {(() => ({ shared: import('@bottlify/cellar').SharedIndex } | null)) | null} [join]
 *     a worker joined: the cache's one memory and its index's root; null where none can be
 */

/**
 * Two lanes of FNV-1a over the key's UTF-16 units, each from its own basis,
 * the second over each unit plus its place: the name a key's function is kept
 * under. A name two keys share costs a miss (the entry says whose it is),
 * never a wrong function.
 *
 * @param {string} key
 */
export function keptName(key){
    let a = FNV_OFFSET;
    let b = FNV_PRIME;
    for (let i = 0; i < key.length; i++)
    {
        const unit = key.charCodeAt(i);
        a = fnv1aStep(a, unit);
        b = fnv1aStep(b, unit + i);
    }
    return `${(a >>> 0).toString(36)}.${(b >>> 0).toString(36)}`;
}

/** @param {Uint8Array} bytes @param {number} at @param {Uint8Array} part */
function matches(bytes, at, part){
    for (let i = 0; i < part.length; i++)
    {
        if (bytes[at + i] !== part[i])
        {
            return false;
        }
    }
    return true;
}

/**
 * An entry laid out: its length, and how to write it at an offset of a
 * buffer's bytes, each part once, where it goes.
 *
 * @param {string} key @param {ArrayLike<number>} shape @param {KeptFunction} kept
 * @returns {{ length: number, write: (target: Uint8Array, at?: number) => void,
 *     same: (bytes: Uint8Array) => boolean }}
 */
export function entryOf(key, shape, { functions, own, calls, body, region, formation }){
    const keyBytes = encoder.encode(key);
    const shaped = listBytes(shape).slice();
    const rest = valueBytes([functions, own, calls, region]);
    const shapeAt = ENTRY_WORDS * 4 + keyBytes.length;
    const bodyAt = shapeAt + shaped.length;
    const restAt = bodyAt + body.length;
    const proofAt = restAt + rest.length;
    const lists = formation && valueBytes(formation.inputs.lists);
    let length = proofAt;
    if (lists && formation)
    {
        length += formation.inputs.form.length + lists.length;
        for (const { bytes } of formation.sources)
        {
            length += 12 + bytes.length;
        }
    }
    return {
        length,
        same(bytes){
            if (bytes.length !== length || !holdsKey(bytes, key))
            {
                return false;
            }
            const view = new DataView(bytes.buffer, bytes.byteOffset, length);
            return view.getUint32(8, true) === shaped.length
                && view.getUint32(12, true) === body.length
                && view.getUint32(16, true) === rest.length && matches(bytes, shapeAt, shaped)
                && matches(bytes, bodyAt, body) && matches(bytes, restAt, rest)
                && (!formation || sameFormation(view, bytes, proofAt, formation));
        },
        write(target, at = 0){
            const view = new DataView(target.buffer, target.byteOffset + at, length);
            view.setUint32(0, length, true);
            view.setUint32(4, keyBytes.length, true);
            view.setUint32(8, shaped.length, true);
            view.setUint32(12, body.length, true);
            view.setUint32(16, rest.length, true);
            target.set(keyBytes, at + ENTRY_WORDS * 4);
            target.set(shaped, at + shapeAt);
            target.set(body, at + bodyAt);
            target.set(rest, at + restAt);
            if (lists && formation)
            {
                const { form } = formation.inputs;
                target.set(form, at + proofAt);
                target.set(lists, at + proofAt + form.length);
                let pos = proofAt + form.length + lists.length;
                for (const { start, bytes } of formation.sources)
                {
                    view.setFloat64(pos, start, true);
                    view.setUint32(pos + 8, bytes.length, true);
                    target.set(bytes, at + pos + 12);
                    pos += 12 + bytes.length;
                }
            }
        },
    };
}

/**
 * @param {DataView} view @param {Uint8Array} bytes @param {number} at
 * @param {NonNullable<KeptFunction['formation']>} formation
 */
function sameFormation(view, bytes, at, { inputs, sources }){
    at = afterInputs(bytes, at, inputs);
    if (at < 0)
    {
        return false;
    }
    for (const source of sources)
    {
        if (view.getFloat64(at, true) !== source.start
            || view.getUint32(at + 8, true) !== source.bytes.length
            || !matches(bytes, at + 12, source.bytes))
        {
            return false;
        }
        at += 12 + source.bytes.length;
    }
    return true;
}

/**
 * Both values carry their own lengths. Only a complete match reaches the source spans.
 * @param {Uint8Array} bytes @param {number} at @param {import('./emit-built.js').Inputs} inputs
 */
function afterInputs(bytes, at, { form, lists }){
    return matches(bytes, at, form) ? matchNumbers(bytes, at + form.length, lists) : -1;
}

/**
 * @typedef {{ inputs: import('./emit-built.js').Inputs, read: (address: number) => number }} Replay
 * @param {DataView} view @param {Uint8Array} bytes @param {number} at @param {Replay} replay
 */
function verified(view, bytes, at, { inputs, read }){
    at = afterInputs(bytes, at, inputs);
    if (at < 0 || at >= bytes.length)
    {
        return false;
    }
    while (at < bytes.length)
    {
        if (at + 12 > bytes.length)
        {
            return false;
        }
        const start = view.getFloat64(at, true);
        const length = view.getUint32(at + 8, true);
        at += 12;
        if (!length || at + length > bytes.length)
        {
            return false;
        }
        for (let i = 0; i < length; i++)
        {
            if (read(start + i) !== bytes[at++])
            {
                return false;
            }
        }
    }
    return true;
}

/**
 * Whether the entry in `bytes` is kept under `key`, compared where it lies: a
 * key is ASCII as the emitter makes it, its units the bytes; one that is not
 * is encoded to compare.
 *
 * @param {Uint8Array} bytes @param {string} key
 */
function holdsKey(bytes, key){
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    if (bytes.length < ENTRY_WORDS * 4 || view.getUint32(0, true) !== bytes.length)
    {
        return false;
    }
    return matchesText(bytes, ENTRY_WORDS * 4, view.getUint32(4, true), key);
}

/** @param {Uint8Array} bytes @param {number} from @param {number} length @param {string} key */
function matchesText(bytes, from, length, key){
    let i = 0;
    for (; i < key.length; i++)
    {
        const unit = key.charCodeAt(i);
        if (unit >= 0x80)
        {
            break;
        }
        if (i >= length || bytes[from + i] !== unit)
        {
            return false;
        }
    }
    if (i === key.length)
    {
        return length === key.length;
    }
    const encoded = encoder.encode(key);
    if (encoded.length !== length)
    {
        return false;
    }
    for (let j = i; j < length; j++)
    {
        if (bytes[from + j] !== encoded[j])
        {
            return false;
        }
    }
    return true;
}

/**
 * A function the caller keeps after the cache loan ends.
 * @param {Uint8Array} bytes @param {string} key @param {ArrayLike<number>} shape
 */
export function takeEntry(bytes, key, shape){
    const kept = entryView(bytes, key, shape);
    return kept ? ownFunction(kept) : undefined;
}

/** @param {KeptFunction} kept */
function ownFunction(kept){
    kept.body = kept.body.slice();
    return kept;
}

/**
 * The body borrows the cache entry until the reader returns. The other
 * fields are decoded values independent of the cache.
 * @param {Uint8Array} bytes @param {string} key @param {ArrayLike<number> | Replay} shape
 * @returns {KeptFunction | undefined | null} null when only the numeric shape is available
 */
function entryView(bytes, key, shape){
    if (!holdsKey(bytes, key))
    {
        return undefined;
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    const shapeAt = ENTRY_WORDS * 4 + view.getUint32(4, true);
    const bodyAt = shapeAt + view.getUint32(8, true);
    const restAt = bodyAt + view.getUint32(12, true);
    if ('read' in shape)
    {
        const at = restAt + view.getUint32(16, true);
        if (at === bytes.length)
        {
            return null;
        }
        if (!verified(view, bytes, at, shape))
        {
            return undefined;
        }
    }
    else
    {
        const asked = listBytes(shape);
        if (asked.length !== bodyAt - shapeAt || !matches(bytes, shapeAt, asked))
        {
            return undefined;
        }
    }
    const [functions, own, calls, region] = valueAt(bytes, restAt);
    return { functions, own, calls, body: bytes.subarray(bodyAt, restAt), region };
}

/**
 * An entry read whole, its key included: what a store holds, listed (the
 * bench that weighs keepers on the functions a run emitted).
 *
 * @param {Uint8Array} bytes
 * @returns {{ key: string, shape: number[], kept: KeptFunction }}
 */
export function readEntry(bytes){
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    const keyLength = view.getUint32(4, true);
    const key = decodeText(bytes.subarray(ENTRY_WORDS * 4, ENTRY_WORDS * 4 + keyLength));
    const shape = valueAt(bytes, ENTRY_WORDS * 4 + keyLength);
    return { key, shape, kept: /** @type {KeptFunction} */ (takeEntry(bytes, key, shape)) };
}

/**
 * The functions kept in `space`: what any thread of the run kept under a
 * key, every other takes. The context goes into the key whole, as every
 * thread must name it alike.
 *
 * @param {KeptSpace} space @param {{ notStored: number }} [counts]
 * @returns {import('./emit-built.js').EmitCache}
 */
export function keptEmitCache(space, counts){
    // The last key's name: the emitter keeps under the key it just missed.
    let lastKey = '';
    let lastName = '';
    /** @param {string} key */
    const nameOf = key=>{
        if (key !== lastKey)
        {
            lastKey = key;
            lastName = keptName(key);
        }
        return lastName;
    };
    /** @type {import('./emit-built.js').EmitCache} */
    const cache = {
        hits: 0,
        missed: '',
        context: signature=>signature,
        nameOf,
        take: (key, shape)=>cache.withFunction(key, shape, ownFunction),
        withFunction(key, shape, consume){
            cache.missed = 'absent';
            const name = nameOf(key);
            const taken = space.with(name, bytes=>{
                const kept = entryView(bytes, key, shape);
                if (!kept)
                {
                    cache.missed = kept === null ? 'unverified'
                        : holdsKey(bytes, key) ? 'shape' : 'other key';
                    return undefined;
                }
                cache.missed = '';
                cache.hits++;
                return consume(kept);
            });
            if (cache.missed === 'absent' && space.look?.(name) === 'cold')
            {
                cache.missed = 'cold';
            }
            return taken;
        },
        keep(key, shape, kept){
            const entry = entryOf(key, shape, kept);
            const name = nameOf(key);
            if (space.with(name, entry.same))
            {
                return;
            }
            if (space.fill)
            {
                if (!space.fill(name, entry.length, entry.write) && counts)
                {
                    counts.notStored++;
                }
                return;
            }
            // A translation worker hands a transferable record to the owner.
            const bytes = new Uint8Array(entry.length);
            entry.write(bytes);
            if (!space.put(name, bytes) && counts)
            {
                counts.notStored++;
            }
        },
    };
    return cache;
}

/**
 * A space a thread that only reads the run's cache keeps through: it reads
 * through `with`, and the entries it would keep wait in `taken()` for the
 * thread that writes, which puts them (`putAll`) - a worker hands them over
 * with its answer, their buffers transferred.
 *
 * @param {<T>(name: string, read: (body: Uint8Array) => T) => T | undefined} read
 * @param {KeptSpace['look']} [look]
 * @returns {KeptSpace & { taken: () => { name: string, bytes: Uint8Array }[] }}
 */
export function readingSpace(read, look = undefined){
    /** @type {{ name: string, bytes: Uint8Array }[]} */
    let waiting = [];
    return {
        with: read,
        ...look ? { look } : {},
        put(name, bytes){
            waiting.push({ name, bytes });
            return true;
        },
        taken(){
            const out = waiting;
            waiting = [];
            return out;
        },
    };
}

/**
 * Puts `bytes` under `name` unless the body there is the same already: a
 * second thread that emitted the function too writes nothing, and another
 * key's or another shape's function under the name gives way to the newer,
 * as a thread's own cache keeps the last.
 *
 * @param {KeptSpace} space @param {string} name @param {Uint8Array} bytes
 */
function putNew(space, name, bytes){
    const same = space.with(name, body=>body.length === bytes.length
        && body.every((byte, at)=>byte === bytes[at]));
    return same === true || space.put(name, bytes);
}

/**
 * The entries a reading thread handed over, put by the thread that writes.
 *
 * @param {KeptSpace} space @param {{ name: string, bytes: Uint8Array }[] | undefined} entries
 * @returns {number} Entries the owner could not keep.
 */
export function putAll(space, entries){
    let notStored = 0;
    for (const { name, bytes } of entries ?? [])
    {
        if (!putNew(space, name, bytes))
        {
            notStored++;
        }
    }
    return notStored;
}
