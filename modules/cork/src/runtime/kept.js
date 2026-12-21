/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A run shares emitted functions through Cellar. The owner writes a reservation
 * and workers hand over the same record in a transfer buffer. Only the full key
 * and shape or its formation proof authorize a hit under a hashed name.
 */

import { FNV_OFFSET, FNV_PRIME, fnv1aStep } from '../hash.js';
import { decodeText } from './text.js';
import { Reader, Writer, matchNumbers, valueAt } from './values.js';


// The run cache has its own format. The persistent module record is independent.
const VERSION = 0x01464b43;
const HEADER = 24;

/**
 * @typedef {Object} KeptFunction
 * @property {[number, number[], number[], number][]} functions  type, declarations, hints, bytes
 * @property {number} own  which of them is the region's
 * @property {number[]} calls  triples of LEB128 offset, length and function in this group
 * @property {Uint8Array} body  the first body, or both on an owned read
 * @property {Uint8Array} [second]  a second body borrowed from the builder
 * @property {{ inputs: import('./emit-built.js').Inputs,
 *     sources: NonNullable<import('../region.js').Region['sources']> }} [formation]
 * @property {Omit<import('./emit-built.js').BatchRegion, 'exportName'>} region
 */

/**
 * @typedef {Object} KeptSpace  only the owner can fill a reservation directly
 * @property {<T>(name: string, read: (body: Uint8Array) => T) => T | undefined} with
 *     the body read in place inside `read`, never kept past it; undefined on a miss
 * @property {(name: string, bytes: Uint8Array) => boolean} put  a copy kept
 * @property {(name: string, length: number, write: (into: Uint8Array) => void)
 *     => boolean} [fill]  write a reservation directly on the owner's thread
 * @property {(length: number) => Uint8Array} [piece]  where a body to `put` is written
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

/** @param {Writer} out @param {number[]} list */
function numbers(out, list){
    out.uint(list.length);
    for (let i = 0; i < list.length; i++)
    {
        out.uint(list[i]);
    }
}

/** @param {Writer} out @param {[string, number][]} pairs */
function writeCounts(out, pairs){
    out.uint(pairs.length);
    for (let i = 0; i < pairs.length; i++)
    {
        out.text(pairs[i][0]);
        out.uint(pairs[i][1]);
    }
}

/** Only the names in diagnostics need text. The module takes declarations and hints
 * before the loan ends, so their ranges need no enclosing lists.
 * @param {Writer} out @param {KeptFunction} kept */
function metadata(out, { functions, own, calls, region }){
    out.uint(own);
    numbers(out, calls);
    out.uint(functions.length);
    for (let i = 0; i < functions.length; i++)
    {
        const fn = functions[i];
        out.uint(fn[0]);
        out.uint(fn[3]);
        numbers(out, fn[1]);
        numbers(out, fn[2]);
    }
    out.int(region.entryTop);
    out.uint(region.instructions);
    out.uint(region.x87RelaxedReads);
    out.uint(region.labels.length);
    for (let i = 0; i < region.labels.length; i++)
    {
        out.uint(region.labels[i][0]);
        out.uint(region.labels[i][1]);
    }
    numbers(out, region.cut);
    numbers(out, region.closed);
    writeCounts(out, region.unsupported);
    writeCounts(out, region.refusals);
    writeCounts(out, region.relaxedReads);
    if (region.privateLabels)
    {
        out.list(region.privateLabels);
    }
}

/** @param {string} key @param {ArrayLike<number>} shape @param {KeptFunction} kept */
export function entryOf(key, shape, kept){
    const { body, second, formation } = kept;
    const size = new Writer(undefined, HEADER);
    size.text(key, false);
    const shapeAt = size.at;
    size.list(shape);
    const bodyAt = size.at;
    size.at += body.length + (second?.length ?? 0);
    const metaAt = size.at;
    metadata(size, kept);
    const proofAt = size.at;
    if (formation)
    {
        size.at += formation.inputs.form.length;
        size.list(formation.inputs.lists);
        for (const source of formation.sources)
        {
            size.at += 12 + source.bytes.length;
        }
    }
    const length = size.at;
    /** @param {Uint8Array} target @param {number} at @param {boolean} compare */
    function visit(target, at, compare){
        const view = new DataView(target.buffer, target.byteOffset + at, length);
        if (compare)
        {
            if (!headerMatches(view, length) || view.getUint32(8, true) !== shapeAt
                || view.getUint32(12, true) !== bodyAt || view.getUint32(16, true) !== metaAt
                || view.getUint32(20, true) !== proofAt)
            {
                return false;
            }
        }
        else
        {
            view.setUint32(0, VERSION, true);
            view.setUint32(4, length, true);
            view.setUint32(8, shapeAt, true);
            view.setUint32(12, bodyAt, true);
            view.setUint32(16, metaAt, true);
            view.setUint32(20, proofAt, true);
        }
        const out = new Writer(target, at + HEADER, compare);
        out.text(key, false);
        out.list(shape);
        out.raw(body);
        if (second)
        {
            out.raw(second);
        }
        metadata(out, kept);
        if (formation)
        {
            if (compare)
            {
                return out.same && sameFormation(view, target, proofAt, formation);
            }
            out.raw(formation.inputs.form);
            out.list(formation.inputs.lists);
            for (const source of formation.sources)
            {
                view.setFloat64(out.at - at, source.start, true);
                view.setUint32(out.at - at + 8, source.bytes.length, true);
                out.at += 12;
                out.raw(source.bytes);
            }
        }
        return out.same;
    }
    return {
        length,
        /** @param {Uint8Array} bytes */
        same: bytes=>bytes.length === length && visit(bytes, 0, true),
        /** @param {Uint8Array} target */
        write(target, at = 0){
            visit(target, at, false);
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

/** @param {DataView} view @param {number} length */
function headerMatches(view, length){
    return length >= HEADER && view.getUint32(0, true) === VERSION
        && view.getUint32(4, true) === length;
}

/** @param {Uint8Array} bytes @param {string} key @param {DataView} view */
function holdsKey(bytes, key, view){
    if (!headerMatches(view, bytes.length))
    {
        return false;
    }
    const end = view.getUint32(8, true);
    // Emitter keys are ASCII. Equal byte and unit counts rule out multibyte text.
    if (end === HEADER + key.length)
    {
        for (let i = 0; i < key.length; i++)
        {
            const unit = key.charCodeAt(i);
            if (unit >= 128 || unit !== bytes[HEADER + i])
            {
                return false;
            }
        }
        return true;
    }
    const check = new Writer(bytes, HEADER, true);
    check.text(key, false);
    return check.same && check.at === end;
}

/** @type {never[]} */
const empty = [];
Object.freeze(empty);
const none = new Uint8Array(0);

/** A cursor valid only during the reader's call. The module owns all lists
 * that outlive it. */
export class FunctionLoan extends Reader {
    constructor(){
        super(none, 0, 0);
        /** @type {Uint8Array} */
        this.body = none;
        this.own = 0;
        /** @type {number[]} */
        this.calls = empty;
        this.count = 0;
    }

    release(){
        this.bytes = this.body = none;
        this.calls = empty;
        this.at = this.end = 0;
    }

    /** @param {Uint8Array} bytes @param {number} at @param {number} end
     * @param {Uint8Array} body */
    open(bytes, at, end, body){
        this.bytes = bytes;
        this.at = at;
        this.end = end;
        this.body = body;
        this.own = this.uint();
        this.calls = this.numbers();
        this.count = this.uint();
        return this;
    }

    /** @returns {number[]} */
    numbers(){
        const length = this.length();
        if (!length)
        {
            return empty;
        }
        const list = new Array(length);
        for (let i = 0; i < length; i++)
        {
            list[i] = this.uint();
        }
        return list;
    }

    /** @returns {[string, number][]} */
    counts(){
        const length = this.length();
        if (!length)
        {
            return empty;
        }
        const pairs = new Array(length);
        for (let i = 0; i < length; i++)
        {
            pairs[i] = [this.text(), this.uint()];
        }
        return pairs;
    }

    /** @returns {KeptFunction['region']} */
    region(){
        const entryTop = this.int();
        const instructions = this.uint();
        const x87RelaxedReads = this.uint();
        const labels = new Array(this.length());
        for (let i = 0; i < labels.length; i++)
        {
            labels[i] = [this.uint(), this.uint()];
        }
        return { entryTop, instructions, x87RelaxedReads,
            labels, cut: this.numbers(), closed: this.numbers(), unsupported: this.counts(),
            refusals: this.counts(), relaxedReads: this.counts(),
            ...this.at < this.end ? { privateLabels: this.value() } : {} };
    }
}

/** @param {FunctionLoan} loan @returns {KeptFunction} */
function ownFunction(loan){
    /** @type {KeptFunction['functions']} */
    const functions = [];
    for (let i = 0; i < loan.count; i++)
    {
        const type = loan.uint(), length = loan.uint();
        functions.push([type, loan.numbers(), loan.numbers(), length]);
    }
    return { functions, own: loan.own, calls: loan.calls, body: loan.body.slice(),
        region: loan.region() };
}

/** @param {Uint8Array} bytes @param {string} key @param {ArrayLike<number> | Replay} shape
 * @param {DataView} view @param {FunctionLoan} loan */
function entryView(bytes, key, shape, view, loan){
    if (!holdsKey(bytes, key, view))
    {
        return undefined;
    }
    const shapeAt = view.getUint32(8, true);
    const bodyAt = view.getUint32(12, true);
    const metaAt = view.getUint32(16, true);
    const proofAt = view.getUint32(20, true);
    if (bodyAt <= shapeAt || metaAt < bodyAt || proofAt <= metaAt || proofAt > bytes.length)
    {
        return undefined;
    }
    if ('read' in shape)
    {
        if (proofAt === bytes.length)
        {
            return null;
        }
        if (!verified(view, bytes, proofAt, shape))
        {
            return undefined;
        }
    }
    else
    {
        const check = new Writer(bytes, shapeAt, true);
        check.list(shape);
        if (!check.same || check.at !== bodyAt)
        {
            return undefined;
        }
    }
    return loan.open(bytes, metaAt, proofAt, bytes.subarray(bodyAt, metaAt));
}

/** @param {Uint8Array} bytes */
export function readEntry(bytes){
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    const shapeAt = view.getUint32(8, true);
    const key = decodeText(bytes.subarray(HEADER, shapeAt));
    const shape = valueAt(bytes, shapeAt);
    const loan = entryView(bytes, key, shape, view, new FunctionLoan());
    if (!loan)
    {
        throw new Error('kept: invalid entry');
    }
    return { key, shape, kept: ownFunction(loan) };
}

// Keep the cursor between batches, never the bytes. A nested reader needs its own.
const cursor = new FunctionLoan();

/**
 * The functions kept in `space`: what any thread of the run kept under a
 * key, every other takes. The context goes into the key whole, as every
 * thread must name it alike.
 *
 * @param {KeptSpace} space @param {{ notStored: number }} [counts]
 * @param {ReturnType<typeof import('./kept-tally.js').createKeptTally>} [tally]
 * @returns {import('./emit-built.js').EmitCache}
 */
export function keptEmitCache(space, counts, tally){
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
        tally,
        context: signature=>signature,
        nameOf,
        take: (key, shape)=>cache.withFunction(key, shape, ownFunction),
        withFunction(key, shape, consume){
            cache.missed = 'absent';
            const name = nameOf(key);
            const taken = space.with(name, bytes=>{
                const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
                const loan = cursor.bytes === none ? cursor : new FunctionLoan();
                try
                {
                    const kept = entryView(bytes, key, shape, view, loan);
                    if (!kept)
                    {
                        cache.missed = kept === null ? 'unverified'
                            : holdsKey(bytes, key, view) ? 'shape' : 'other key';
                        return undefined;
                    }
                    cache.missed = '';
                    cache.hits++;
                    return consume(kept);
                }
                finally
                {
                    loan.release();
                }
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
                if (space.fill(name, entry.length, entry.write))
                {
                    tally?.wrote(name, entry.length);
                }
                else if (counts)
                {
                    counts.notStored++;
                }
                return;
            }
            // A translation worker hands its record to the owner.
            const bytes = space.piece?.(entry.length) ?? new Uint8Array(entry.length);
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
 * with its answer, written in `piece`s where it has them, else in buffers transferred.
 *
 * @param {<T>(name: string, read: (body: Uint8Array) => T) => T | undefined} read
 * @param {KeptSpace['look']} [look] @param {KeptSpace['piece']} [piece]
 * @returns {KeptSpace & { taken: () => { name: string, bytes: Uint8Array }[] }}
 */
export function readingSpace(read, look = undefined, piece = undefined){
    /** @type {{ name: string, bytes: Uint8Array }[]} */
    let waiting = [];
    return {
        with: read,
        ...look ? { look } : {},
        ...piece ? { piece } : {},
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
 * @param {ReturnType<typeof import('./kept-tally.js').createKeptTally>} [tally]
 * @returns {number} Entries the owner could not keep.
 */
export function putAll(space, entries, tally){
    let notStored = 0;
    for (const { name, bytes } of entries ?? [])
    {
        if (putNew(space, name, bytes))
        {
            tally?.wrote(name, bytes.length);
        }
        else
        {
            notStored++;
        }
    }
    return notStored;
}
