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
 * out as an entry (`entryOf`): the key itself, the region's shape, the
 * function's body and the rest the emitter answered. A take reads the entry in
 * place, and hands it back only where the key and the shape are the ones
 * asked: two keys of one name are two misses, never one's function for the
 * other's.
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

const encoder = new TextEncoder();

/** An entry's leading words: its whole length, the key's bytes, the shape's bytes,
 * the body's bytes, the rest's bytes. */
const ENTRY_WORDS = 5;

/**
 * The tags of the values an entry's shape and rest are written in (`writeValue`):
 * what JSON would say of them, read back without a text to parse. An integer is
 * zigzag LEB128 - an address of a 64-bit program past 4 GiB as exactly as a
 * block's exit code - and a list of integers has one tag for all.
 */
const INT = 0;
const FLOAT = 1;
const TEXT = 2;
const LIST = 3;
const RECORD = 4;
const INTS = 5;
const NULL = 6;
const FALSE = 7;
const TRUE = 8;

/** Where values are written (`writeValue`), from 0 each time. */
let written = new Uint8Array(4096);
let writtenAt = 0;
const float = new Float64Array(1);
const floatBytes = new Uint8Array(float.buffer);

/** @param {number} bytes */
function room(bytes){
    if (writtenAt + bytes > written.length)
    {
        const grown = new Uint8Array(2 * (writtenAt + bytes));
        grown.set(written.subarray(0, writtenAt));
        written = grown;
    }
}

/** An integer zigzag stays exact under 2 ** 53. @param {unknown} value */
const isInt = value=>Number.isInteger(value) && Math.abs(/** @type {number} */ (value)) < 2 ** 52
    && !Object.is(value, -0);

/** @param {number} value */
function writeInt(value){
    room(8);
    let zigzag = value < 0 ? -2 * value - 1 : 2 * value;
    for (; zigzag >= 128; zigzag = Math.floor(zigzag / 128))
    {
        written[writtenAt++] = zigzag % 128 | 0x80;
    }
    written[writtenAt++] = zigzag;
}

/** @param {ArrayLike<unknown>} list */
function writeList(list){
    let ints = list.length > 0;
    for (let i = 0; ints && i < list.length; i++)
    {
        ints = isInt(list[i]);
    }
    room(1);
    written[writtenAt++] = ints ? INTS : LIST;
    writeInt(list.length);
    for (let i = 0; i < list.length; i++)
    {
        if (ints)
        {
            writeInt(/** @type {number} */ (list[i]));
        }
        else
        {
            writeValue(list[i]);
        }
    }
}

/** @param {string} text */
function writeText(text){
    const bytes = encoder.encode(text);
    writeInt(bytes.length);
    room(bytes.length);
    written.set(bytes, writtenAt);
    writtenAt += bytes.length;
}

/**
 * A value as JSON would keep it - numbers, text, lists and records of them -
 * written at `writtenAt`.
 *
 * @param {unknown} value
 */
function writeValue(value){
    room(9);
    if (typeof value === 'number')
    {
        if (isInt(value))
        {
            written[writtenAt++] = INT;
            writeInt(value);
            return;
        }
        written[writtenAt++] = FLOAT;
        float[0] = value;
        written.set(floatBytes, writtenAt);
        writtenAt += 8;
    }
    else if (typeof value === 'string')
    {
        written[writtenAt++] = TEXT;
        writeText(value);
    }
    else if (typeof value === 'boolean')
    {
        written[writtenAt++] = value ? TRUE : FALSE;
    }
    else if (value === null || value === undefined)
    {
        written[writtenAt++] = NULL;
    }
    else if (Array.isArray(value))
    {
        writeList(value);
    }
    else if (typeof value === 'object')
    {
        const fields = Object.entries(value).filter(([, field])=>field !== undefined);
        written[writtenAt++] = RECORD;
        writeInt(fields.length);
        for (const [name, field] of fields)
        {
            writeText(name);
            writeValue(field);
        }
    }
    else
    {
        throw new TypeError(`kept: a ${typeof value} has no form in an entry`);
    }
}

/** Where values are read from (`readValue`). @type {Uint8Array} */
let reading = new Uint8Array(0);
let readingAt = 0;

function readInt(){
    let zigzag = 0;
    for (let byte = 0x80, scale = 1; byte >= 0x80; scale *= 128)
    {
        byte = reading[readingAt++];
        zigzag += (byte & 0x7f) * scale;
    }
    return zigzag % 2 === 1 ? -(zigzag + 1) / 2 : zigzag / 2;
}

function readText(){
    const length = readInt();
    readingAt += length;
    return decodeText(reading.subarray(readingAt - length, readingAt));
}

/** @returns {any} */
function readValue(){
    const tag = reading[readingAt++];
    switch (tag)
    {
        case INT: return readInt();
        case FLOAT:
            floatBytes.set(reading.subarray(readingAt, readingAt + 8));
            readingAt += 8;
            return float[0];
        case TEXT: return readText();
        case NULL: return null;
        case FALSE: return false;
        case TRUE: return true;
        case INTS: case LIST: {
            const list = new Array(readInt());
            for (let i = 0; i < list.length; i++)
            {
                list[i] = tag === INTS ? readInt() : readValue();
            }
            return list;
        }
        case RECORD: {
            /** @type {Record<string, any>} */
            const record = {};
            for (let count = readInt(); count > 0; count--)
            {
                const name = readText();
                record[name] = readValue();
            }
            return record;
        }
        default: throw new Error(`kept: an entry's value has an unknown tag ${tag}`);
    }
}

/**
 * The value written at `at` of `bytes`.
 * @param {Uint8Array} bytes @param {number} at
 */
function valueAt(bytes, at){
    reading = bytes;
    readingAt = at;
    const value = readValue();
    reading = new Uint8Array(0);
    return value;
}

/** A shape as an entry holds it, good until the next is written. @param {ArrayLike<number>} shape */
function shapeBytes(shape){
    writtenAt = 0;
    writeList(shape);
    return written.subarray(0, writtenAt);
}

/**
 * @typedef {Object} KeptFunction  A hit: the region's function and its copies', in module order.
 * @property {[number, number[], number[], number][]} functions  type, locals, hints, body length
 * @property {number} own  which of them is the region's
 * @property {number[]} calls  where `body` names one of them, as triples: the index's LEB128
 *     offset, its bytes, which of them
 * @property {Uint8Array} body  their bodies, one after another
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
export function entryOf(key, shape, { functions, own, calls, body, region }){
    const keyBytes = encoder.encode(key);
    const shaped = shapeBytes(shape).slice();
    writtenAt = 0;
    writeValue([functions, own, calls, region]);
    const rest = written.slice(0, writtenAt);
    const shapeAt = ENTRY_WORDS * 4 + keyBytes.length;
    const bodyAt = shapeAt + shaped.length;
    const restAt = bodyAt + body.length;
    const length = restAt + rest.length;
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
                && matches(bytes, bodyAt, body) && matches(bytes, restAt, rest);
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
        },
    };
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
    const length = view.getUint32(4, true);
    const from = ENTRY_WORDS * 4;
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
    return kept && ownFunction(kept);
}

/** @param {KeptFunction} kept */
function ownFunction(kept){
    kept.body = kept.body.slice();
    return kept;
}

/**
 * The body borrows the cache entry until the reader returns. The other
 * fields are decoded values independent of the cache.
 * @param {Uint8Array} bytes @param {string} key @param {ArrayLike<number>} shape
 * @returns {KeptFunction | undefined}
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
    const asked = shapeBytes(shape);
    if (asked.length !== bodyAt - shapeAt || !matches(bytes, shapeAt, asked))
    {
        return undefined;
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
            return space.with(nameOf(key), bytes=>{
                const kept = entryView(bytes, key, shape);
                if (!kept)
                {
                    cache.missed = holdsKey(bytes, key) ? 'shape' : 'other key';
                    return undefined;
                }
                cache.missed = '';
                cache.hits++;
                return consume(kept);
            });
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
 * @returns {KeptSpace & { taken: () => { name: string, bytes: Uint8Array }[] }}
 */
export function readingSpace(read){
    /** @type {{ name: string, bytes: Uint8Array }[]} */
    let waiting = [];
    return {
        with: read,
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
