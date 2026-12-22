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
 * A record is the module's bytes behind a small header of what the
 * runtime needs to publish it without the emitter: the block starts and
 * their labels, the labels cut, the x87 top it was compiled for, the
 * instruction count, the shape.
 */

import { FNV_OFFSET, POSITION_OFFSET, fnv1aStep, positionStep } from '../hash.js';
import { decodeText } from './text.js';

const encoder = new TextEncoder();

/**
 * Bumped whenever the emitter changes what it emits for the same bytes, or
 * the record's format changes: a record of another version is a miss.
 */
export const CACHE_VERSION = 9001;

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
 * what publishing asks of the formed region (`summary`, `summary.js`), with
 * which a later run takes it without forming the region. Read back, the summary is
 * its text (`summaryText`), parsed only for the record taken (`summaryOfShape`): a
 * lookup reads many records it does not take.
 *
 * @typedef {{ hash: string, targets?: [number, number[]][], stops?: number[],
 *     bases?: [number, number][], wide?: boolean, narrow?: boolean, floats?: boolean,
 *     moved?: boolean, checked?: boolean, frameFallback?: number, ownWindows?: boolean,
 *     copies?: boolean, summary?: import('./summary.js').RegionSummary,
 *     summaryText?: string }} RegionShape
 */

/** A summary is immutable. Its text lives only as long as its view or a live record.
 * @type {WeakMap<import('./summary.js').RegionSummary, string>} */
const serialized = new WeakMap();

/** @param {import('./summary.js').RegionSummary} summary */
export function textOfSummary(summary){
    let text = serialized.get(summary);
    if (text === undefined)
    {
        text = JSON.stringify(summary);
        serialized.set(summary, text);
    }
    return text;
}

/**
 * A shape's summary, parsed from its text the first time it is asked for.
 * @param {RegionShape} shape @returns {import('./summary.js').RegionSummary | undefined}
 */
export function summaryOfShape(shape){
    if (shape.summary === undefined && shape.summaryText !== undefined)
    {
        const summary = JSON.parse(shape.summaryText);
        serialized.set(summary, shape.summaryText);
        shape.summary = summary;
    }
    return shape.summary;
}

/**
 * @typedef {Object} CachedRegion
 * @property {Uint8Array} module       the wasm module holding the region; empty in a
 *     record whose module is a batch's, kept apart under `moduleKey`
 * @property {string} [exportName]     the region's function in the module (`r0` when absent)
 * @property {string} [moduleKey]      where the batch module's bytes are kept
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

/** Where a record's texts are encoded, to be copied once into the record. */
let texts = new Uint8Array(1 << 12);

/** `text` encoded into `texts` from `at` on, answering where it ends.
 * @param {string} text @param {number} at */
function encodeAt(text, at){
    // A UTF-16 unit is three bytes at most.
    if (texts.length < at + 3 * text.length)
    {
        const grown = new Uint8Array(2 * (at + 3 * text.length));
        grown.set(texts.subarray(0, at));
        texts = grown;
    }
    return at + encoder.encodeInto(text, texts.subarray(at)).written;
}

/**
 * A region's record: a header, then its module. `inPlace`: the module was made with
 * room before it in its buffer (`toBytes(RECORD_ROOM)`), which the header takes - the
 * record is then a view over that buffer, its module not copied.
 *
 * @param {CachedRegion} region @param {number} [version] @param {boolean} [inPlace]
 * @returns {Uint8Array}
 */
export function packRegion(region, version = CACHE_VERSION, inPlace = false){
    const { summary, summaryText, ...shape } = region.shape ?? {};
    // The summary apart, after the header: a lookup reads it as text, unparsed.
    const summed = summaryText ?? (summary === undefined ? undefined : textOfSummary(summary));
    const summaryBytes = summed === undefined ? 0 : encodeAt(summed, 0);
    const encoded = encodeAt(JSON.stringify({
        labels: region.labels, cut: region.cut, entryTop: region.entryTop,
        instructions: region.instructions,
        ...(region.privateLabels ? { privateLabels: region.privateLabels } : {}),
        ...(region.exportName === undefined ? {} : { exportName: region.exportName }),
        ...(region.moduleKey === undefined ? {} : { moduleKey: region.moduleKey }),
        ...(region.linked ? { linked: true } : {}),
        ...(region.closed?.length ? { closed: region.closed } : {}),
        ...(region.shape === undefined ? {} : { shape }),
        ...(summaryBytes === 0 ? {} : { summaryBytes }),
    }), summaryBytes);
    const headerBytes = encoded - summaryBytes;
    const head = 12 + encoded;
    const { module } = region;
    const laid = inPlace && head <= Math.min(RECORD_ROOM, module.byteOffset);
    const out = laid
        ? new Uint8Array(module.buffer, module.byteOffset - head, head + module.length)
        : new Uint8Array(head + module.length);
    const view = new DataView(out.buffer, out.byteOffset, head);
    view.setUint32(0, MAGIC, true);
    view.setUint32(4, version, true);
    view.setUint32(8, headerBytes, true);
    out.set(texts.subarray(summaryBytes, encoded), 12);
    out.set(texts.subarray(0, summaryBytes), 12 + headerBytes);
    if (!laid)
    {
        out.set(module, head);
    }
    return out;
}

/**
 * The region back, or null for bytes of another version or shape.
 *
 * @param {Uint8Array} bytes @returns {CachedRegion | null}
 */
export function unpackRegion(bytes, version = CACHE_VERSION){
    if (bytes.length < 12)
    {
        return null;
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.getUint32(0, true) !== MAGIC || view.getUint32(4, true) !== version)
    {
        return null;
    }
    const length = view.getUint32(8, true);
    if (12 + length > bytes.length)
    {
        return null;
    }
    try
    {
        const header = JSON.parse(decodeText(bytes.subarray(12, 12 + length)));
        const summaryAt = 12 + length;
        const summaryEnd = summaryAt + (header.summaryBytes ?? 0);
        if (!Array.isArray(header.labels) || !Array.isArray(header.cut)
            || typeof header.entryTop !== 'number' || typeof header.instructions !== 'number'
            || !Number.isInteger(summaryEnd) || summaryEnd > bytes.length)
        {
            return null;
        }
        if (summaryEnd > summaryAt && typeof header.shape?.hash === 'string')
        {
            header.shape.summaryText = decodeText(bytes.subarray(summaryAt, summaryEnd));
        }
        return {
            module: bytes.subarray(summaryEnd), labels: header.labels, cut: header.cut,
            entryTop: header.entryTop, instructions: header.instructions,
            ...(Array.isArray(header.privateLabels) ? { privateLabels: header.privateLabels } : {}),
            ...(typeof header.exportName === 'string' ? { exportName: header.exportName } : {}),
            ...(typeof header.moduleKey === 'string' ? { moduleKey: header.moduleKey } : {}),
            ...(header.linked === true ? { linked: true } : {}),
            ...(Array.isArray(header.closed) ? { closed: header.closed } : {}),
            ...(typeof header.shape?.hash === 'string' ? { shape: header.shape } : {}),
        };
    }
    catch {
        return null;
    }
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
