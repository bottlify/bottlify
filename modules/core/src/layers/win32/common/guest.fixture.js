/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A library's `guest` over a test's own bytes: the memory layer's accessors,
 * the same that a run's view goes through, over readable and writable
 * regions from address 0 to the buffer's end - what a handler is handed,
 * with no machine around it. `ends` parts them where an allocation ends and
 * nothing may be read across it, as memory refuses a read across a region's
 * end.
 */

import { test } from 'node:test';
import { testRun as run } from '../../../system/byte-run.fixture.js';
import { ByteRange } from '../../../system/byte-range.js';
import { createAccessors } from '../../memory/internal/accessors.js';
import { Access, RegionKind, createRegionMap } from '../../memory/internal/regions.js';
import { createGuest } from './guest.js';

export const testRange = ()=>new ByteRange(run);

/**
 * @param {Uint8Array} bytes  the guest's memory, byte 0 at address `at`
 * @param {4 | 8} [pointerSize]
 * @param {number[]} [ends]  where one region ends and the next begins
 * @param {number} [from]  where memory begins: nothing below it is there
 * @param {number} [at]  the address of the first byte, past 4 GiB for a 64-bit
 *     process's image there
 */
export function heapGuest(bytes, pointerSize = 4, ends = [], from = 0, at = 0){
    return createGuest(accessorsOver(bytes, ends, from, at), pointerSize);
}

/** A guest with Cellar storage. Use heapGuest for a standalone heap and its refusal paths.
 * @type {typeof heapGuest} */
export const guestOver = (bytes, pointerSize, ends, from, at)=>{
    const guest = heapGuest(bytes, pointerSize, ends, from, at);
    guest.run = run;
    return guest;
};

/**
 * A single virtual region split into physical frames. Folds see borrowed
 * pieces, contiguous reads cannot cross a frame and a joined view is a test
 * failure. Scalar operations retain the normal memory layer's semantics.
 * @param {Uint8Array} bytes @param {4 | 8} [pointerSize]
 * @param {number[]} [frames] absolute addresses starting another frame
 * @param {number} [from] @param {number} [at]
 */
export function splitGuestOver(bytes, pointerSize = 4, frames = [], from = 0, at = 0){
    const guest = createGuest(accessorsOver(bytes, [], from, at, frames), pointerSize);
    guest.run = run;
    guest.view = (address, length)=>{
        const piece = guest.contiguous(address, length);
        if (!piece)
        {
            throw new Error('unexpected joined view across physical frames');
        }
        return piece;
    };
    return guest;
}

/**
 * A test run at both widths, named with its width: the same body given a
 * 32-bit guest's pointer size, then a 64-bit one's.
 *
 * @param {string} name @param {(pointerSize: 4 | 8) => Promise<void> | void} body
 */
export function testAtWidths(name, body){
    for (const pointerSize of /** @type {const} */ ([4, 8]))
    {
        test(`${name}, ${pointerSize * 8}-bit`, ()=>body(pointerSize));
    }
}

/**
 * The memory layer's accessors over a test's bytes, as `guestOver` lays them
 * out: for a test that counts or marks what goes through them before the
 * guest is made over them.
 *
 * @param {Uint8Array} bytes @param {number[]} [ends] @param {number} [from] @param {number} [at]
 * @param {number[]} [frames] physical frame boundaries, independent of virtual regions
 * @param {boolean} [mirrored] the bytes lie from address 0 as well as `at`
 */
export function accessorsOver(bytes, ends = [], from = 0, at = 0, frames = [],
    mirrored = false)
{
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const regions = createRegionMap();
    const top = at + bytes.length;
    const first = Math.max(from, at);
    const starts = [first, ...ends.filter(end=>end > first && end < top).sort((a, b)=>a - b)];
    starts.forEach((base, index)=>regions.register({ name: `test ${index}`, base,
        size: (starts[index + 1] ?? top) - base, kind: RegionKind.STACK,
        access: Access.READ_WRITE }));
    if (mirrored)
    {
        regions.register({ name: 'low', base: 0, size: bytes.length, kind: RegionKind.STACK,
            access: Access.READ_WRITE });
    }
    /** @param {number} address */
    const offset = address=>(mirrored && address < at ? address : address - at);
    const cuts = [...frames].sort((a, b)=>a - b);
    return createAccessors({ regions, raw: {
        readPhysical: (address, length)=>bytes.subarray(offset(address), offset(address) + length),
        contiguousPhysical: (address, length)=>
            cuts.some(cut=>cut > address && cut < address + length)
                ? null : bytes.subarray(offset(address), offset(address) + length),
        foldPhysical: (address, length, take, seed)=>{
            let start = address;
            const end = address + length;
            for (const cut of cuts)
            {
                if (cut > start && cut < end)
                {
                    seed = take(seed, start - address, bytes.subarray(offset(start), offset(cut)));
                    start = cut;
                }
            }
            return take(seed, start - address,
                bytes.subarray(offset(start), offset(start) + end - start));
        },
        snapshotPhysical: (address, length)=>bytes.slice(offset(address), offset(address) + length),
        writePhysicalInto: (address, length, make)=>{
            let start = address;
            const end = address + length;
            for (const cut of cuts)
            {
                if (cut > start && cut < end)
                {
                    make(bytes.subarray(offset(start), offset(cut)), start - address);
                    start = cut;
                }
            }
            make(bytes.subarray(offset(start), offset(start) + end - start), start - address);
        },
        writePhysical: (address, data)=>bytes.set(data, offset(address)),
        readU32: address=>view.getUint32(offset(address), true),
        writeU32Data: (address, value)=>view.setUint32(offset(address), value >>> 0, true),
    } });
}

/** The page a recorded guest's memory is made of as it is first touched. */
const PAGE = 0x1000;

/**
 * A guest over the whole 4 GiB a test may name, its pages made zeroed as
 * they are first touched, that keeps what each write wrote: by the address
 * it was written at, its bytes as they went in (`written`), for a test that
 * reads an out-parameter back as the handler wrote it. A string at an
 * address `names` holds reads as that text in either width, for a test that
 * hands names without laying them out. `use` lays a test's own buffer over
 * the addresses from 0, read and written in place from then on.
 *
 * `touched` hears where each byte, word, dword and block read or written lies, and its size.
 *
 * @param {{ names?: Record<number, string> | Map<number, string>, pointerSize?: 4 | 8,
 *     touched?: (address: number, size: number) => void }} [options]
 * @returns {{ guest: import('./guest.js').Guest, written: Map<number, Uint8Array>,
 *     bytes: (address: number, length: number) => Uint8Array,
 *     plant: (address: number, data: ArrayLike<number>) => void,
 *     use: (flat: Uint8Array) => void }}
 */
export function recordingGuest({ names, pointerSize = 4, touched = ()=>{} } = {}){
    /** @type {Map<number, Uint8Array>} */
    const pages = new Map();
    /** @param {number} at */
    const page = at=>{
        const number = Math.floor(at / PAGE);
        let found = pages.get(number);
        if (!found)
        {
            found = new Uint8Array(PAGE);
            pages.set(number, found);
        }
        return found;
    };
    /** @type {Uint8Array | null} */
    let flat = null;
    /** @param {number} at */
    const byteAt = at=>(flat && at < flat.length ? flat[at] : page(at)[at % PAGE]);
    /** @param {number} address @param {number} length */
    const bytes = (address, length)=>Uint8Array.from({ length }, (_, at)=>byteAt(address + at));
    /** @param {number} address @param {ArrayLike<number>} data */
    const plant = (address, data)=>{
        for (let at = 0; at < data.length; at++)
        {
            const where = address + at;
            if (flat && where < flat.length)
            {
                flat[where] = data[at];
            }
            else
            {
                page(where)[where % PAGE] = data[at];
            }
        }
    };
    /** @type {Map<number, Uint8Array>} */
    const written = new Map();
    /** @param {number} address @param {Uint8Array} data */
    const write = (address, data)=>{
        plant(address, data);
        written.set(address, data.slice());
    };
    /** @param {number} address @param {number} length */
    const value = (address, length)=>bytes(address, length)
        .reduceRight((sum, byte)=>sum * 0x100 + byte, 0);
    /** @param {number} address @param {number} number @param {number} length */
    const put = (address, number, length)=>write(address,
        Uint8Array.from({ length }, (_, at)=>Math.floor((number >>> 0) / 2 ** (8 * at)) & 0xff));
    /**
     * @template T @param {number} address @param {number} size @param {() => T} act @returns {T}
     */
    const seen = (address, size, act)=>{
        touched(address, size);
        return act();
    };
    /** @param {number} address @param {number} unit @param {number} limit */
    const terminator = (address, unit, limit)=>{
        let count = 0;
        for (let at = 0; at + unit <= limit; at += unit, count++)
        {
            if (value(address + at, unit) === 0)
            {
                return count;
            }
        }
        return count;
    };
    const guest = createGuest({
        readU8: address=>seen(address, 1, ()=>value(address, 1)),
        readU16: address=>seen(address, 2, ()=>value(address, 2)),
        readU32: address=>seen(address, 4, ()=>value(address, 4)),
        writeU8: (address, number)=>seen(address, 1, ()=>put(address, number, 1)),
        writeU16: (address, number)=>seen(address, 2, ()=>put(address, number, 2)),
        writeU32: (address, number)=>seen(address, 4, ()=>put(address, number, 4)),
        readBytes: (address, length)=>seen(address, length, ()=>bytes(address, length)),
        window: bytes,
        writeBytes: (address, data)=>seen(address, data.length, ()=>write(address, data)),
        fillBytes: (address, number, length)=>seen(address, length,
            ()=>write(address, new Uint8Array(length).fill(number))),
        scanCString: (address, limit = 4096)=>terminator(address, 1, limit),
        scanWideString: (address, limit = 8192)=>terminator(address, 2, limit),
    }, pointerSize);
    if (names)
    {
        const { text } = guest;
        /** @type {import('./guest.js').Guest['text']} */
        guest.text = (address, wide, limit, counted)=>{
            const named = names instanceof Map ? names.get(address) : names[address];
            // Cut at the limit, as the guest's reader is.
            return named === undefined ? text(address, wide, limit, counted)
                : named.slice(0, limit === undefined ? undefined : wide ? limit >> 1 : limit);
        };
        guest.cstr = (address, limit)=>guest.text(address, false, limit);
        guest.wstr = (address, limit)=>guest.text(address, true, limit);
    }
    return { guest, written, bytes, plant, use: given=>{
        flat = given;
    } };
}

/**
 * How much the host's external memory (array buffers and the like) grew
 * across a call, and what it threw: a handler that makes a buffer of a
 * guest's length before the guest's memory says it is there shows as
 * gigabytes here, where Windows faulted at the destination's first byte.
 *
 * @param {() => unknown} call
 * @returns {{ grown: number, error: any }}
 */
export function externalGrowth(call){
    const before = process.memoryUsage().external;
    let error = null;
    try
    {
        call();
    }
    catch (e){
        error = e;
    }
    return { grown: process.memoryUsage().external - before, error };
}

/** The most a call that writes into the guest in place may grow external memory by. */
export const IN_PLACE = 4 * 2 ** 20;

/** A heap with no room, for a host that must be given one and a test that reads nothing whole. */
export const NO_HEAP = Object.freeze({ allocate: ()=>0, free: (/** @type {number} */ address)=>{
    void address;
} });

/**
 * A heap over a test's guest bytes from `base` to `end`: blocks handed out
 * one after another and never reused, 0 when the rest has no room, and the
 * blocks not freed yet (`live`), for a test that holds a call to freeing
 * what it took.
 *
 * @param {number} base @param {number} end
 */
export function heapOver(base, end){
    let next = base;
    /** @type {Set<number>} */
    const live = new Set();
    return {
        live,
        /** @param {number} bytes */
        allocate(bytes){
            const size = (Math.max(bytes, 1) + 15) & ~15;
            if (next + size > end)
            {
                return 0;
            }
            const at = next;
            next += size;
            live.add(at);
            return at;
        },
        /** @param {number} address */
        free(address){
            live.delete(address);
        },
    };
}

/**
 * A volume's `readInto` over `held` (a node's whole file) that hands a range
 * in pieces of 64 KiB, as a file past a mebibyte is held.
 *
 * @param {(node: any) => Uint8Array} held
 */
export function readIntoPieces(held){
    /**
     * @param {any} node @param {number} offset @param {number} length
     * @param {(bytes: Uint8Array, at: number) => void} put
     */
    return (node, offset, length, put)=>{
        const range = held(node).subarray(offset, offset + length);
        for (let at = 0; at < range.length; at += 0x10000)
        {
            put(range.subarray(at, at + 0x10000), at);
        }
        return range.length;
    };
}

/**
 * A volume of named files that hands each only in pieces of 64 KiB and reads
 * a range of at most that, for a test that holds a reader to never asking
 * for a file whole: the files by path, and the opens not yet closed
 * (`opened`).
 *
 * @param {Record<string, Uint8Array>} held
 */
export function piecesVolume(held){
    const named = new Map(Object.entries(held).map(([path, bytes])=>[path.toLowerCase(), bytes]));
    /** @type {Set<object>} */
    const opened = new Set();
    /** @type {WeakMap<object, Uint8Array>} */
    const of = new WeakMap();
    /** @type {WeakMap<object, string>} */
    const names = new WeakMap();
    const keep = (/** @type {object} */ node, /** @type {Uint8Array} */ bytes)=>{
        of.set(node, bytes);
        named.set(/** @type {string} */ (names.get(node)), bytes);
    };
    return {
        opened,
        /** @param {string} path */
        stat: path=>{
            const bytes = named.get(path.toLowerCase());
            return bytes ? { isDirectory: false, exists: true, size: bytes.length } : null;
        },
        /** @param {string} path
         * @param {{ read?: boolean, create?: boolean, truncate?: boolean }} [mode] */
        open: (path, { create = false, truncate = false } = {})=>{
            const key = path.toLowerCase();
            const bytes = truncate ? undefined : named.get(key);
            if (!bytes && !create)
            {
                return null;
            }
            const node = {};
            names.set(node, key);
            keep(node, bytes ?? new Uint8Array(0));
            opened.add(node);
            return node;
        },
        /** @param {object} node @param {number} offset @param {Uint8Array} bytes */
        write: (node, offset, bytes)=>{
            const before = /** @type {Uint8Array} */ (of.get(node));
            const after = new Uint8Array(Math.max(before.length, offset + bytes.length));
            after.set(before);
            after.set(bytes, offset);
            keep(node, after);
            return bytes.length;
        },
        /** @param {object} node */
        close: node=>void opened.delete(node),
        readInto: readIntoPieces(node=>/** @type {Uint8Array} */ (of.get(node))),
        /** @param {object} node @param {number} offset @param {number} length */
        read: (node, offset, length)=>{
            if (length > 0x10000)
            {
                throw new Error(`a read of ${length} bytes: past a piece, the file read whole`);
            }
            return /** @type {Uint8Array} */ (of.get(node)).slice(offset, offset + length);
        },
    };
}
