/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The per-bundle translation cache: a region's module is a pure function
 * of its bytes, its entry, the layout and this emitter, so the second run
 * of a program translates nothing it ran the first time. A region is still
 * formed (a decode, cheap) on every run, which is what checks its bytes;
 * what the store saves is the emitting and the encoding, the costly part.
 *
 * A region is kept under its entry, the x87 top it is entered at and the
 * run's modes -- what a run knows before it forms it. What forming made of
 * it is in its record (`RegionShape`): which callees it formed in depend
 * on what the run had sampled by then, and a run that formed it otherwise forms it again as
 * the record says before it compares the bytes. A version of other bytes at
 * the same entry - code the program patches as it runs - is kept beside it,
 * under that key and its own bytes' hash.
 *
 * A record is the module's bytes behind a few words of what the
 * runtime needs to publish it without the emitter: the block starts and
 * their labels, the labels cut, the x87 top it was compiled for, the
 * instruction count, the shape.
 */

import { FNV_OFFSET, POSITION_OFFSET, fnv1aStep, positionStep } from '../hash.js';
import { wholeSummary } from './summary.js';

/**
 * Bumped whenever the emitter changes what it emits for the same bytes, or
 * the record's format changes: a record of another version is a miss.
 */
export const CACHE_VERSION = 237;

/** Only checked functions need the private labels and the live MMX top. */
export const TRANSFER_CHECKS_VARIANT = 'V2';

const MAGIC = 0x4b524f43; // 'CORK'

/**
 * What the emitter reads besides a region's bytes, its entry and the layout:
 * the host's features and the settings that change the code it emits -- a
 * store taken with other ones must not answer.
 *
 * @param {{ simd: boolean, tailCalls: boolean, defaultNaNNegative?: boolean,
 *     armHost?: boolean }} features
 * @param {string} variant  the emitting settings, as the runtime names them
 */
const flagsOf = (features, variant)=>(features.simd ? 's' : '-') + (features.tailCalls ? 't' : '-')
    + (features.defaultNaNNegative ? 'n' : '-') + (features.armHost ? 'a' : '') + variant;

/**
 * @typedef {{ version: number, features: Parameters<typeof flagsOf>[0],
 *     variant?: string, layoutId: string, bundleId: string }} Namespace
 */

/** @param {Namespace} of */
function prefixOf({ version, features, variant = '', layoutId, bundleId }){
    return `cork/${version}${flagsOf(features, variant)}/${layoutId}/${bundleId}/`;
}

/** The namespace is shared by every lookup of a run. @param {Namespace} of */
export function cacheKeys(of){
    const prefix = prefixOf(of);
    /** @param {number} entry @param {string} kept */
    return (entry, kept)=>prefix + entry.toString(16) + '/' + kept;
}

/**
 * What a module's bytes hash to, the last part of its `moduleKey`: two FNV-1a
 * lanes over the bytes, 64 bits with their length beside it. Every batch of a
 * bundle shares one namespace, and a record whose module key another batch's
 * bytes answered would run the other batch's code.
 *
 * @param {Uint8Array} bytes
 */
export function moduleDigest(bytes){
    let low = FNV_OFFSET;
    let high = POSITION_OFFSET;
    for (let i = 0; i < bytes.length; i++)
    {
        low = fnv1aStep(low, bytes[i]);
        high = positionStep(high, bytes[i], i);
    }
    return `${(high >>> 0).toString(16)}${(low >>> 0).toString(16).padStart(8, '0')}`
        + `-${bytes.length.toString(16)}`;
}

/**
 * The key a batch module's bytes are kept under: named by what they hash to,
 * so every region record of the batch names the same bytes, and a batch of
 * other regions later never takes a record's name.
 *
 * @param {Namespace} of
 * @param {Uint8Array} bytes
 * @param {string} [digest]  `moduleDigest` of the bytes, where it was taken already (a
 *     translation worker takes it: over a module of megabytes it held the engine thread)
 */
export function moduleKey(of, bytes, digest = moduleDigest(bytes)){
    return prefixOf(of) + `module/${digest}`;
}

/**
 * What forming made of a stored region, and what it was compiled as: its
 * bytes' hash, by indirect call the callees formed in (`targets`), the code other regions
 * held that it does not take in (`stops`), its x87 precision and float
 * arithmetic, whether that precision is one its run moved the entry to
 * (`moved`), whether its entries test the x87 stack's shape (`checked`
 * not), whether each block tests its own windows (`ownWindows`: a region that kept
 * leaving held for a window it does not reach), whether its loops' blocks have
 * entries of their own (`copies`), and
 * what publishing asks of the formed region (`summary`, the words of `summary.js`), with
 * which a later run takes it without forming the region.
 *
 * @typedef {{ hash: string, targets?: [number, number[]][], stops?: number[],
 *     bases?: [number, number][], wide?: boolean, narrow?: boolean, floats?: boolean,
 *     moved?: boolean, checked?: boolean, frameFallback?: number, ownWindows?: boolean,
 *     copies?: boolean, summary?: import('./summary.js').RegionSummary }} RegionShape
 */

/**
 * @typedef {Object} CachedRegion
 * @property {Uint8Array} module       the wasm module holding the region; empty in a
 *     record whose module is a batch's, kept apart under `moduleKey`
 * @property {string} [exportName]     the region's function in the module (`r0` when absent)
 * @property {string} [moduleKey]      where the batch module's bytes are kept
 * @property {string} [options]        what else its function was emitted under, hashed
 *     (`optionsOf`): a relink takes it only for the same
 * @property {boolean} [linked]        the module is a relinked one, which gathers many regions
 * @property {[number, number][]} labels  block start -> label
 * @property {[number, number][]} [privateLabels]  copy label -> guest address, checked code only
 * @property {number[]} cut            labels of blocks that leave at once
 * @property {number[]} [closed]       starts of the blocks inside the loops that have no entry
 *     (`closed` of a translation)
 * @property {number} entryTop
 * @property {number} instructions
 * @property {RegionShape} [shape]     a region's, not a module's
 */

/** The room a module leaves before its bytes for its record's header (`toBytes(RECORD_ROOM)`). */
export const RECORD_ROOM = 128;

/**
 * A record's words, by place: MAGIC and VERSION; WORDS, how many there are, the summary's last
 * (`summary.js`), and FROM, where it begins; what `CachedRegion` says in a number each, EXPORT
 * the function's of `r<number>` plus one; how many there are of each list, plus one where one
 * can be absent, TARGETS in words; the two words of the bytes' hash and of OPTIONS, 0 for
 * none said. The lists follow in
 * the order of their counts, KEY the module key's characters, four a word.
 */
const VERSION = 1, WORDS = 2, FROM = 3, FLAGS = 4, ENTRY_TOP = 5, INSTRUCTIONS = 6, EXPORT = 7,
    FALLBACK = 8, HASH = 9;
const LABELS = 11, CUT = 12, CLOSED = 13, PRIVATE = 14, STOPS = 15, BASES = 16, TARGETS = 17,
    KEY = 18, OPTIONS = 19;
const HEADER = 21;
/** The words one of each list takes, from LABELS on; an address of a list a run's samples or
 * registers gave takes two, as it can lie past 4 GiB. */
const WIDTHS = [2, 1, 1, 2, 2, 4, 1, 1];
/** The lists that can be absent, which is not the same as empty. */
const ABSENT = PRIVATE;

/** `linked`, whether there is a shape, and what of a shape is so or not. */
const LINKED = 1, SHAPED = 2;
const SHAPE_FLAGS = /** @type {const} */ (['wide', 'narrow', 'floats', 'moved', 'checked',
    'ownWindows', 'copies']);
const SHAPE_FLAG = 4;

/** Where a record's words are written before it is laid out. */
let page = new Uint32Array(1 << 10);
let next = 0;

/** @param {number} word */
function put(word){
    if (next === page.length)
    {
        const longer = new Uint32Array(2 * next);
        longer.set(page);
        page = longer;
    }
    page[next++] = word;
}

/** @param {number} address */
function putAddress(address){
    put(address);
    put(Math.floor(address / 2 ** 32));
}

/** The number an export's name is made of. @param {string} name */
function exportNumber(name){
    const number = Number(name.slice(1));
    if (name !== `r${number >>> 0}`)
    {
        throw new Error(`cork: a record of the function ${name}`);
    }
    return number;
}

/**
 * A region's record: its words, then its module. `inPlace`: the module was made with
 * room before it in its buffer (`toBytes(RECORD_ROOM)`), which the words take - the
 * record is then a view over that buffer, its module not copied.
 *
 * @param {CachedRegion} region @param {number} [version] @param {boolean} [inPlace]
 * @returns {Uint8Array}
 */
export function packRegion(region, version = CACHE_VERSION, inPlace = false){
    const { labels, cut, closed = [], privateLabels, shape, moduleKey: key } = region;
    next = 0;
    for (let i = 0; i < HEADER; i++)
    {
        put(0);
    }
    page[0] = MAGIC;
    page[VERSION] = version;
    page[FLAGS] = (region.linked === true ? LINKED : 0) | (shape === undefined ? 0 : SHAPED);
    page[ENTRY_TOP] = region.entryTop;
    page[INSTRUCTIONS] = region.instructions;
    page[EXPORT] = region.exportName === undefined ? 0 : exportNumber(region.exportName) + 1;
    putHash(OPTIONS, region.options ?? '');
    page[LABELS] = labels.length;
    page[CUT] = cut.length;
    page[CLOSED] = closed.length;
    putPairs(labels);
    cut.forEach(put);
    closed.forEach(put);
    if (privateLabels)
    {
        page[PRIVATE] = privateLabels.length + 1;
        putPairs(privateLabels);
    }
    if (shape !== undefined)
    {
        putShape(shape);
    }
    if (key !== undefined)
    {
        page[KEY] = key.length + 1;
        for (let i = 0; i < key.length; i += 4)
        {
            // A character past the string is NaN, and no bits.
            put(key.charCodeAt(i) | key.charCodeAt(i + 1) << 8 | key.charCodeAt(i + 2) << 16
                | key.charCodeAt(i + 3) << 24);
        }
    }
    page[FROM] = next;
    const summary = shape?.summary;
    const words = page[WORDS] = next + (summary?.length ?? 0);
    const { module } = region;
    const head = 4 * words;
    const laid = inPlace && head <= Math.min(RECORD_ROOM, module.byteOffset);
    const out = laid
        ? new Uint8Array(module.buffer, module.byteOffset - head, head + module.length)
        : new Uint8Array(head + module.length);
    out.set(new Uint8Array(page.buffer, 0, 4 * next));
    if (summary !== undefined)
    {
        out.set(new Uint8Array(summary.buffer, summary.byteOffset, summary.byteLength), 4 * next);
    }
    if (!laid)
    {
        out.set(module, head);
    }
    return out;
}

/** @param {[number, number][]} pairs */
function putPairs(pairs){
    for (let i = 0; i < pairs.length; i++)
    {
        put(pairs[i][0]);
        put(pairs[i][1]);
    }
}

/** @param {number} at @param {string} hash  sixteen digits, or none */
function putHash(at, hash){
    page[at] = parseInt(hash.slice(0, 8), 16);
    page[at + 1] = parseInt(hash.slice(8), 16);
}

/** @param {Uint32Array} words @param {number} at */
const hashAt = (words, at)=>words[at].toString(16).padStart(8, '0')
    + words[at + 1].toString(16).padStart(8, '0');

/** @param {RegionShape} shape */
function putShape(shape){
    SHAPE_FLAGS.forEach((name, i)=>{
        page[FLAGS] |= shape[name] === true ? SHAPE_FLAG << i : 0;
    });
    page[FALLBACK] = shape.frameFallback ?? 0;
    putHash(HASH, shape.hash);
    if (shape.stops !== undefined)
    {
        page[STOPS] = shape.stops.length + 1;
        shape.stops.forEach(putAddress);
    }
    if (shape.bases !== undefined)
    {
        page[BASES] = shape.bases.length + 1;
        shape.bases.forEach(base=>base.forEach(putAddress));
    }
    if (shape.targets !== undefined)
    {
        const from = next;
        for (const [site, callees] of shape.targets)
        {
            putAddress(site);
            put(callees.length);
            callees.forEach(putAddress);
        }
        page[TARGETS] = next - from + 1;
    }
}

/** The key read last, and its words: a batch's regions name one module. */
let lastKey = '';
let lastWords = new Uint32Array(0);

/**
 * A record read back: its words, copied once out of the store's memory, and what
 * `CachedRegion` says of them, each list made when it is asked for - a lookup reads many
 * records it does not take.
 * @implements {CachedRegion}
 */
class StoredRegion {
    /** @param {Uint32Array} words @param {Uint8Array} module */
    constructor(words, module){
        this.words = words;
        this.module = module;
        /** @type {RegionShape | null | undefined} */
        this.made = undefined;
        /** @type {[number, number][] | undefined} */
        this.starts = undefined;
    }

    get entryTop(){
        return this.words[ENTRY_TOP];
    }

    get instructions(){
        return this.words[INSTRUCTIONS];
    }

    get exportName(){
        return this.words[EXPORT] === 0 ? undefined : `r${this.words[EXPORT] - 1}`;
    }

    get linked(){
        return (this.words[FLAGS] & LINKED) !== 0 ? true : undefined;
    }

    get labels(){
        return this.starts ??= pairsOf(this.words, LABELS);
    }

    get privateLabels(){
        return this.words[PRIVATE] === 0 ? undefined : pairsOf(this.words, PRIVATE);
    }

    get cut(){
        return numbersOf(this.words, CUT);
    }

    get closed(){
        return this.words[CLOSED] === 0 ? undefined : numbersOf(this.words, CLOSED);
    }

    get moduleKey(){
        return this.words[KEY] === 0 ? undefined : keyOfWords(this.words);
    }

    get options(){
        return this.words[OPTIONS] === 0 && this.words[OPTIONS + 1] === 0 ? undefined
            : hashAt(this.words, OPTIONS);
    }

    get shape(){
        if (this.made === undefined)
        {
            this.made = (this.words[FLAGS] & SHAPED) === 0 ? null : shapeOfWords(this.words);
        }
        return this.made ?? undefined;
    }
}

/** How many of a list there are. @param {Uint32Array} words @param {number} list */
const countOf = (words, list)=>(list < ABSENT ? words[list] : Math.max(0, words[list] - 1));

/** The words a list takes. @param {Uint32Array} words @param {number} list */
const lengthOf = (words, list)=>(list === KEY ? Math.ceil(countOf(words, KEY) / 4)
    : countOf(words, list) * WIDTHS[list - LABELS]);

/** Where a list begins; past KEY: where they end. @param {Uint32Array} words
 * @param {number} list */
function placeOf(words, list){
    let place = HEADER;
    for (let before = LABELS; before < list; before++)
    {
        place += lengthOf(words, before);
    }
    return place;
}

/** @param {Uint32Array} words @param {number} list @returns {[number, number][]} */
function pairsOf(words, list){
    const from = placeOf(words, list);
    const pairs = new Array(countOf(words, list));
    for (let i = 0; i < pairs.length; i++)
    {
        pairs[i] = [words[from + 2 * i], words[from + 2 * i + 1]];
    }
    return pairs;
}

/** @param {Uint32Array} words @param {number} list @returns {number[]} */
function numbersOf(words, list){
    const from = placeOf(words, list);
    const numbers = new Array(countOf(words, list));
    for (let i = 0; i < numbers.length; i++)
    {
        numbers[i] = words[from + i];
    }
    return numbers;
}

/** @param {Uint32Array} words @param {number} at */
const addressAt = (words, at)=>words[at] + (words[at + 1] | 0) * 2 ** 32;

/** @param {Uint32Array} words */
function keyOfWords(words){
    const from = placeOf(words, KEY);
    const length = words[KEY] - 1;
    const count = Math.ceil(length / 4);
    let same = lastKey.length === length;
    for (let i = 0; same && i < count; i++)
    {
        same = lastWords[i] === words[from + i];
    }
    if (!same)
    {
        lastWords = words.slice(from, from + count);
        lastKey = String.fromCharCode(...new Uint8Array(lastWords.buffer, 0, length));
    }
    return lastKey;
}

/** @param {Uint32Array} words @returns {RegionShape} */
function shapeOfWords(words){
    /** @type {RegionShape} */
    const shape = { hash: hashAt(words, HASH) };
    for (let i = 0; i < SHAPE_FLAGS.length; i++)
    {
        if ((words[FLAGS] & SHAPE_FLAG << i) !== 0)
        {
            shape[SHAPE_FLAGS[i]] = true;
        }
    }
    if (words[FALLBACK] !== 0)
    {
        shape.frameFallback = words[FALLBACK];
    }
    if (words[STOPS] !== 0)
    {
        const from = placeOf(words, STOPS);
        shape.stops = Array.from({ length: words[STOPS] - 1 }, (_, i)=>
            addressAt(words, from + 2 * i));
    }
    if (words[BASES] !== 0)
    {
        const from = placeOf(words, BASES);
        shape.bases = Array.from({ length: words[BASES] - 1 }, (_, i)=>
            [addressAt(words, from + 4 * i), addressAt(words, from + 4 * i + 2)]);
    }
    if (words[TARGETS] !== 0)
    {
        const end = placeOf(words, KEY);
        shape.targets = [];
        for (let at = placeOf(words, TARGETS); at < end; at += 3 + 2 * words[at + 2])
        {
            const first = at + 3;
            shape.targets.push([addressAt(words, at), Array.from({ length: words[at + 2] },
                (_, i)=>addressAt(words, first + 2 * i))]);
        }
    }
    if (words[FROM] < words.length)
    {
        shape.summary = words.subarray(words[FROM]);
    }
    return shape;
}

/** Whether the lists of a record's words, and its summary, are as long as its counts say.
 * @param {Uint32Array} words */
function whole(words){
    const from = words[FROM];
    const key = placeOf(words, KEY);
    if (key + lengthOf(words, KEY) !== from || from > words.length)
    {
        return false;
    }
    let at = placeOf(words, TARGETS);
    while (at < key)
    {
        at += 3 + 2 * words[at + 2];
    }
    return at === key && (from === words.length || wholeSummary(words.subarray(from)));
}

/** A word of bytes not laid on a word's edge. @param {Uint8Array} bytes @param {number} word */
const wordAt = (bytes, word)=>(bytes[4 * word] | bytes[4 * word + 1] << 8
    | bytes[4 * word + 2] << 16 | bytes[4 * word + 3] << 24) >>> 0;

/**
 * The region back, or null for bytes of another version or shape.
 *
 * @param {Uint8Array} bytes @returns {CachedRegion | null}
 */
export function unpackRegion(bytes, version = CACHE_VERSION){
    if (bytes.length < 4 * HEADER)
    {
        return null;
    }
    const count = wordAt(bytes, WORDS);
    if (wordAt(bytes, 0) !== MAGIC || wordAt(bytes, VERSION) !== version
        || count < HEADER || 4 * count > bytes.length)
    {
        return null;
    }
    // Copied out of the store's memory, and to where words can be read.
    const words = new Uint32Array(bytes.slice(0, 4 * count).buffer);
    return whole(words) ? new StoredRegion(words, bytes.subarray(4 * count)) : null;
}

/**
 * Of a store's records, the ones a seed for this emitter needs: every region
 * record of this version and the modules they name. A batch's module whose
 * regions a relink has moved since is named by none of them -- on a load of
 * fifteen hundred functions that was half the store's bytes -- and a record
 * of another version could never be read back; both stay behind.
 *
 * @param {Iterable<[string, Uint8Array]>} records  the store's names and bytes
 * @param {(key: string) => string} nameOf  the name the store keeps a key under
 * @returns {[string, Uint8Array][]}
 */
export function seedRecords(records, nameOf){
    const all = [...records];
    /** @type {Set<string>} */
    const named = new Set();
    /** @type {Set<string>} */
    const regions = new Set();
    for (const [name, bytes] of all)
    {
        const region = unpackRegion(bytes);
        // A module's record has no labels; a region's has one per block.
        if (region !== null && region.labels.length > 0)
        {
            regions.add(name);
            if (region.moduleKey !== undefined)
            {
                named.add(nameOf(region.moduleKey));
            }
        }
    }
    return all.filter(([name])=>regions.has(name) || named.has(name));
}

/**
 * A store in memory: for tests, and for a run whose host has nowhere to
 * keep translations across starts.
 *
 * @returns {import('../../../core/src/layers/cpu/engine.js').TranslationStore
 *     & { size: () => number, append: (key: string, bytes: Uint8Array) => Promise<void> }}
 */
export function memoryTranslationStore(){
    /** A record put whole keeps its original view. Only a growing one has spare room.
     * @type {Map<string, Uint8Array | { room: Uint8Array, used: number }>} */
    const records = new Map();
    /** @param {string} key */
    const view = key=>{
        const record = records.get(key);
        return record === undefined || record instanceof Uint8Array
            ? record : record.room.subarray(0, record.used);
    };
    return {
        get: async key=>{
            const record = view(key);
            return record === undefined ? null : new Uint8Array(record);
        },
        /** @template T @param {string} key @param {(record: Uint8Array) => T} read */
        withRecord: (key, read)=>{
            const record = view(key);
            return record === undefined ? null : read(record);
        },
        /** @param {string} key
         * @param {(length: number, write: (into: Uint8Array) => void) => boolean} fill */
        layRecord: (key, fill)=>{
            const record = view(key);
            return record === undefined ? null : fill(record.length, into=>into.set(record));
        },
        put: async(key, bytes)=>{
            records.set(key, bytes);
        },
        /** @param {string} key @param {Uint8Array} bytes */
        append: async(key, bytes)=>{
            const before = records.get(key);
            if (before === undefined)
            {
                records.set(key, bytes);
                return;
            }
            if (!bytes.length)
            {
                return;
            }
            const growing = before instanceof Uint8Array ? { room: before, used: before.length }
                : before;
            const length = growing.used + bytes.length;
            if (length > growing.room.length)
            {
                // Capacity belongs to this store, never to the tail beyond a supplied view.
                const capacity = Math.max(length, growing.used + Math.ceil(growing.used / 2));
                const room = new Uint8Array(capacity);
                room.set(growing.room.subarray(0, growing.used));
                growing.room = room;
            }
            growing.room.set(bytes, growing.used);
            growing.used = length;
            if (before !== growing)
            {
                records.set(key, growing);
            }
        },
        size: ()=>records.size,
    };
}
