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

import { FNV_OFFSET, POSITION_OFFSET, fnv1aStep, hexOf, hexWord, positionStep }
    from '../hash.js';
import { BASES, CLOSED, CUT, ENTRY_TOP, EXPORT, FALLBACK, FLAGS, FROM, HASH, HEADER, INSTRUCTIONS,
    KEY, LABELS, LINKED, OPTIONS, PRIVATE, SHAPED, STOPS, TARGETS, VERSION, WORDS, WordPage,
    exportNameOf, lengthOf, numbersOf, pairsOf, placeOf } from './record-words.js';
import { wholeSummary } from './summary-words.js';

/**
 * Bumped whenever the emitter changes what it emits for the same bytes, or
 * the record's format changes: a record of another version is a miss. A place in
 * the tables or the state page needs no bump: it is in the layout's id (`PLACES`).
 */
export const CACHE_VERSION = 318;

/** Why a function was not taken where its module's record is there and does not read: the
 * engine's thread has it let go (`spoiled`). */
export const UNREADABLE = 'its module does not read';

/** Only checked functions need the private labels and the live MMX top. */
export const TRANSFER_CHECKS_VARIANT = 'V2';

const MAGIC = 0x4b524f43; // 'CORK'
const NO_MODULE = new Uint8Array(0);
/** @type {number[]} */
const NONE = [];

/**
 * What the emitter reads besides a region's bytes, its entry and the layout:
 * the host's features and the settings that change the code it emits -- a
 * store taken with other ones must not answer.
 *
 * @param {{ tailCalls: boolean, defaultNaNNegative?: boolean, armHost?: boolean }} features
 * @param {string} variant  the emitting settings, as the runtime names them
 */
const flagsOf = (features, variant)=>(features.tailCalls ? 't' : '-')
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
    return digestText(high, low, bytes.length);
}

/** What `moduleDigest` answers of so many bytes, from its two words.
 * @param {number} high @param {number} low @param {number} length */
export const digestText = (high, low, length)=>`${(high >>> 0).toString(16)}${
    (low >>> 0).toString(16).padStart(8, '0')}-${length.toString(16)}`;

/** The words `digestText` was made of: the lane of its first digits, and of the last eight.
 * @param {string} digest */
export const digestHigh = digest=>hexWord(digest, 0, digest.indexOf('-') - 8) >>> 0;
/** @param {string} digest */
export const digestLow = digest=>hexWord(digest, digest.indexOf('-') - 8) >>> 0;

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
 * not), whether each access is a window of its own (`ownWindows`: a region that kept
 * leaving held for a wider one), whether its loops' blocks have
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
 * @property {ArrayLike<number>} labels  each block's start and its label, one after another
 * @property {ArrayLike<number>} [privateLabels]  likewise a copy's label and the guest address it
 *     is of, checked code only
 * @property {number[]} cut            labels of blocks that leave at once
 * @property {number[]} [closed]       starts of the blocks inside the loops that have no entry
 *     (`closed` of a translation)
 * @property {number} entryTop
 * @property {number} instructions
 * @property {RegionShape} [shape]     a region's, not a module's
 */

/** The room a module leaves before its bytes for its record's header (`toBytes(RECORD_ROOM)`). */
export const RECORD_ROOM = 128;

/** What of a shape is so or not, in FLAGS from SHAPE_FLAG on. */
const SHAPE_FLAGS = /** @type {const} */ (['wide', 'narrow', 'floats', 'moved', 'checked',
    'ownWindows', 'copies']);
const SHAPE_FLAG = 4;

/** Where a record's words are written before it is laid out. */
const page = new WordPage();

/** The number an export's name is made of. @param {string} name */
function exportNumber(name){
    const number = Number(name.slice(1));
    if (name !== `r${number >>> 0}`)
    {
        throw new Error(`cork: a record of the function ${name}`);
    }
    return number;
}

/** What a record of a version begins with. @param {number} version @param {number} flags */
function begin(version, flags){
    page.next = 0;
    page.blank(HEADER);
    page.words[0] = MAGIC;
    page.words[VERSION] = version;
    page.words[FLAGS] = flags;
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
    const { labels, cut, closed = [], privateLabels, shape } = region;
    begin(version, region.linked === true ? LINKED : 0);
    const { words } = page;
    words[ENTRY_TOP] = region.entryTop;
    words[INSTRUCTIONS] = region.instructions;
    words[EXPORT] = region.exportName === undefined ? 0 : exportNumber(region.exportName) + 1;
    words[LABELS] = labels.length / 2;
    words[CUT] = cut.length;
    words[CLOSED] = closed.length;
    words[PRIVATE] = privateLabels ? privateLabels.length / 2 + 1 : 0;
    page.putAll(labels);
    page.putAll(cut);
    page.putAll(closed);
    page.putAll(privateLabels ?? NONE);
    return finish(region.moduleKey, region.options, shape, region.module, inPlace);
}

/**
 * The record of a region whose module is kept apart: of a batch's row, or of another record,
 * whose words are taken as they are.
 *
 * @param {Uint32Array} from @param {number} at  where its words begin
 * @param {{ moduleKey?: string, options?: string, linked?: boolean, shape?: RegionShape }} as
 * @param {number} [version]
 */
export function packWords(from, at, { moduleKey: key, options, linked, shape },
    version = CACHE_VERSION)
{
    begin(version, linked === true ? LINKED : 0);
    const { words } = page;
    words[ENTRY_TOP] = from[at + ENTRY_TOP];
    words[INSTRUCTIONS] = from[at + INSTRUCTIONS];
    words[EXPORT] = from[at + EXPORT];
    for (let list = LABELS; list <= PRIVATE; list++)
    {
        words[list] = from[at + list];
    }
    page.copy(from, at + HEADER, placeOf(from, at, STOPS));
    return finish(key, options, shape, NO_MODULE, false);
}

/**
 * The rest of the record in `page`, and its bytes.
 *
 * @param {string | undefined} key @param {string | undefined} options
 * @param {RegionShape | undefined} shape @param {Uint8Array} module @param {boolean} inPlace
 */
function finish(key, options, shape, module, inPlace){
    putHash(OPTIONS, options ?? '');
    if (shape !== undefined)
    {
        page.words[FLAGS] |= SHAPED;
        putShape(shape);
    }
    if (key !== undefined)
    {
        page.words[KEY] = key.length + 1;
        for (let i = 0; i < key.length; i += 4)
        {
            // A character past the string is NaN, and no bits.
            page.put(key.charCodeAt(i) | key.charCodeAt(i + 1) << 8 | key.charCodeAt(i + 2) << 16
                | key.charCodeAt(i + 3) << 24);
        }
    }
    page.words[FROM] = page.next;
    page.putAll(shape?.summary ?? NONE);
    page.words[WORDS] = page.next;
    const head = 4 * page.next;
    if (module.length === 0)
    {
        return page.bytes.slice(0, head);
    }
    const laid = inPlace && head <= Math.min(RECORD_ROOM, module.byteOffset);
    const out = laid
        ? new Uint8Array(module.buffer, module.byteOffset - head, head + module.length)
        : new Uint8Array(head + module.length);
    out.set(page.bytes.subarray(0, head));
    if (!laid)
    {
        out.set(module, head);
    }
    return out;
}

/** @param {number} at @param {string} hash  sixteen digits, or none */
function putHash(at, hash){
    page.words[at] = hexWord(hash, 0);
    page.words[at + 1] = hexWord(hash, 8);
}

/** @param {Uint32Array} words @param {number} at */
const hashAt = (words, at)=>hexOf(words[at], words[at + 1]);

/** Whether the 16 digits `hashAt` answers are `hash`'s, told with no text made.
 * @param {Uint32Array} words @param {number} at @param {string} hash */
function isHash(words, at, hash){
    let alike = hash.length === 16;
    for (let i = 0; alike && i < 16; i++)
    {
        const digit = words[at + (i >>> 3)] >>> 28 - 4 * (i & 7) & 15;
        alike = hash.charCodeAt(i) === digit + (digit < 10 ? 0x30 : 0x57);
    }
    return alike;
}

/** @param {number} flags  a record's @param {typeof SHAPE_FLAGS[number]} name */
const flagged = (flags, name)=>(flags & SHAPE_FLAG << SHAPE_FLAGS.indexOf(name)) !== 0;

/** Whether two of a shape's values are alike, lists by what is in them.
 * @param {unknown} a @param {unknown} b @returns {boolean} */
export function same(a, b){
    if (a === b || !Array.isArray(a) || !Array.isArray(b) || a.length !== b.length)
    {
        return a === b;
    }
    for (let i = 0; i < a.length; i++)
    {
        if (!same(a[i], b[i]))
        {
            return false;
        }
    }
    return true;
}

/** @param {RegionShape} shape */
function putShape(shape){
    for (let i = 0; i < SHAPE_FLAGS.length; i++)
    {
        page.words[FLAGS] |= shape[SHAPE_FLAGS[i]] === true ? SHAPE_FLAG << i : 0;
    }
    page.words[FALLBACK] = shape.frameFallback ?? 0;
    putHash(HASH, shape.hash);
    const { stops, bases, targets } = shape;
    if (stops !== undefined)
    {
        page.words[STOPS] = stops.length + 1;
        for (let i = 0; i < stops.length; i++)
        {
            page.putAddress(stops[i]);
        }
    }
    if (bases !== undefined)
    {
        page.words[BASES] = bases.length + 1;
        for (let i = 0; i < bases.length; i++)
        {
            page.putAddress(bases[i][0]);
            page.putAddress(bases[i][1]);
        }
    }
    if (targets !== undefined)
    {
        const from = page.next;
        for (let i = 0; i < targets.length; i++)
        {
            const callees = targets[i][1];
            page.putAddress(targets[i][0]);
            page.put(callees.length);
            for (let k = 0; k < callees.length; k++)
            {
                page.putAddress(callees[k]);
            }
        }
        page.words[TARGETS] = page.next - from + 1;
    }
}

/** The modules' keys last read, by a hash of their words: every region of a batch names one, and
 * regions of a few dozen batches are looked up together. */
const KEYS_KEPT = 1024;
/** @type {string[]} */
const keptKeys = new Array(KEYS_KEPT).fill('');
/** How many places a key may lie at, each given up in turn. */
const KEYS_BESIDE = 4;
let keysTurn = 0;

/**
 * A record read back: its words, copied once out of the store's memory, and what
 * `CachedRegion` says of them, each list made when it is asked for - a lookup reads many
 * records it does not take, and one taken is published of its words.
 * @implements {CachedRegion}
 */
export class StoredRegion {
    /** @param {Uint32Array} words @param {Uint8Array} module */
    constructor(words, module){
        this.words = words;
        this.module = module;
        /** @type {RegionShape | null | undefined} */
        this.made = undefined;
    }

    get entryTop(){
        return this.words[ENTRY_TOP];
    }

    get instructions(){
        return this.words[INSTRUCTIONS];
    }

    get exportName(){
        return this.words[EXPORT] === 0 ? undefined : exportNameOf(this.words[EXPORT] - 1);
    }

    get linked(){
        return (this.words[FLAGS] & LINKED) !== 0 ? true : undefined;
    }

    get labels(){
        return pairsOf(this.words, 0, LABELS);
    }

    get privateLabels(){
        return this.words[PRIVATE] === 0 ? undefined : pairsOf(this.words, 0, PRIVATE);
    }

    get cut(){
        return numbersOf(this.words, 0, CUT);
    }

    get closed(){
        return this.words[CLOSED] === 0 ? undefined : numbersOf(this.words, 0, CLOSED);
    }

    get moduleKey(){
        return this.words[KEY] === 0 ? undefined : keyOfWords(this.words);
    }

    /** Whether its functions lie in the module of that key: what `moduleKey` says, unmade.
     * @param {string} key */
    isIn(key){
        return this.words[KEY] !== 0
            && isKey(key, this.words, placeOf(this.words, 0, KEY), this.words[KEY] - 1);
    }

    /** The number its function's export has in that module (`exportNameOf`), 0 with none. */
    get exported(){
        return Math.max(0, this.words[EXPORT] - 1);
    }

    /** Whether what it was formed from and as is a relink's job: its flags, its bytes, and the
     * lists where either has one. @param {import('./emit-jobs.js').RelinkJob} job */
    isOf(job){
        const { words } = this;
        const flags = words[FLAGS];
        if ((flags & SHAPED) === 0 || words[ENTRY_TOP] !== job.entryTop
            || words[FALLBACK] !== (job.frameFallback ?? 0) || !isHash(words, HASH, job.hash)
            || flagged(flags, 'wide') !== (job.precision === 'wide')
            || flagged(flags, 'narrow') !== (job.precision === 'narrow')
            || flagged(flags, 'floats') !== (job.floats === true)
            || flagged(flags, 'checked') !== (job.checked === true)
            || flagged(flags, 'copies') !== (job.copies === true)
            || flagged(flags, 'ownWindows') !== (job.ownWindows === true))
        {
            return false;
        }
        const listed = words[STOPS] | words[BASES] | words[TARGETS];
        if (listed === 0)
        {
            return job.targets === undefined && job.stops === undefined
                && job.bases === undefined;
        }
        const shape = /** @type {RegionShape} */ (this.shape);
        return same(shape.targets, job.targets) && same(shape.stops, job.stops)
            && same(shape.bases, job.bases);
    }

    /** Whether it was emitted under these: what `options` says, unmade. @param {string} options */
    isUnder(options){
        return isHash(this.words, OPTIONS, options);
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

/** @param {Uint32Array} words @param {number} at */
const addressAt = (words, at)=>words[at] + (words[at + 1] | 0) * 2 ** 32;

/** @param {Uint32Array} words */
function keyOfWords(words){
    const from = placeOf(words, 0, KEY), length = words[KEY] - 1, count = lengthOf(words, 0, KEY);
    let place = length;
    for (let i = from; i < from + count; i++)
    {
        place = Math.imul(place ^ words[i], 0x9e3779b1);
        place ^= place >>> 15;
    }
    for (let k = 0; k < KEYS_BESIDE; k++)
    {
        const key = keptKeys[place + k & KEYS_KEPT - 1];
        if (isKey(key, words, from, length))
        {
            return key;
        }
    }
    const key = String.fromCharCode(
        ...new Uint8Array(words.buffer, words.byteOffset + 4 * from, length));
    keptKeys[place + keysTurn++ % KEYS_BESIDE & KEYS_KEPT - 1] = key;
    return key;
}

/** Whether a key is the one whose characters lie in the words, four in each.
 * @param {string} key @param {Uint32Array} words @param {number} from @param {number} length */
function isKey(key, words, from, length){
    let alike = key.length === length;
    for (let i = 0; alike && i < length; i++)
    {
        alike = key.charCodeAt(i) === (words[from + (i >> 2)] >>> 8 * (i & 3) & 0xff);
    }
    return alike;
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
        const from = placeOf(words, 0, STOPS);
        shape.stops = Array.from({ length: words[STOPS] - 1 }, (_, i)=>
            addressAt(words, from + 2 * i));
    }
    if (words[BASES] !== 0)
    {
        const from = placeOf(words, 0, BASES);
        shape.bases = Array.from({ length: words[BASES] - 1 }, (_, i)=>
            [addressAt(words, from + 4 * i), addressAt(words, from + 4 * i + 2)]);
    }
    if (words[TARGETS] !== 0)
    {
        const end = placeOf(words, 0, KEY);
        shape.targets = [];
        for (let at = placeOf(words, 0, TARGETS); at < end; at += 3 + 2 * words[at + 2])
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
    const key = placeOf(words, 0, KEY);
    if (key + lengthOf(words, 0, KEY) !== from || from > words.length)
    {
        return false;
    }
    let at = placeOf(words, 0, TARGETS);
    while (at < key)
    {
        at += 3 + 2 * words[at + 2];
    }
    return at === key && (from === words.length || wholeSummary(words, from));
}

/** A word of bytes not laid on a word's edge. @param {Uint8Array} bytes @param {number} word */
const wordAt = (bytes, word)=>(bytes[4 * word] | bytes[4 * word + 1] << 8
    | bytes[4 * word + 2] << 16 | bytes[4 * word + 3] << 24) >>> 0;

/**
 * The region back, or null for bytes of another version or shape.
 *
 * @param {Uint8Array} bytes @returns {StoredRegion | null}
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
    const alone = 4 * count === bytes.length;
    page.next = 0;
    page.room(count);
    page.bytes.set(alone ? bytes : bytes.subarray(0, 4 * count));
    const words = page.words.slice(0, count);
    return whole(words) ? new StoredRegion(words, alone ? NO_MODULE : bytes.subarray(4 * count))
        : null;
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
