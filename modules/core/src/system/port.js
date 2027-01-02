/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { lowDword } from './address.js';

/**
 * The guest memory port: the one way host code reads and writes the guest's
 * memory, built once per process width over the memory layer's accessors
 * (`memory` api `port`) and handed to every layer; win32's handlers have it
 * as `host.guest` with the process's text beside it (`win32/common/guest.js`).
 *
 * A number of every width and sign is read and written where it lies: no
 * buffer, no DataView and no closure made for it, a float reinterpreted
 * through one scratch word. Use `foldBytes` for a synchronous read in place
 * and `snapshot` for an owned copy. A contiguous `view` can join frames.
 * Every access is checked by the
 * memory layer against its regions: an address not there, or not for this,
 * is the memory layer's `GUEST_ACCESS` fault, which a handler's guard turns
 * into the access violation Windows raises; a write goes by the memory
 * layer's write path, which charges it, tells the translator of a write over
 * code and is seen by a write watch. x86 has no alignment fault with AC
 * clear, so an unaligned access answers as the bytes do, one straddling two
 * regions faulting where the second is not there. The pointer width is the
 * process's: 8 bytes in a 64-bit one, an address read and written whole up
 * to 2^53, 4 in a 32-bit one; any address below 2^53 is reached, past 4 GiB
 * too.
 */

/**
 * Reduce a range in guest order, borrowing each nonempty piece only inside
 * `take`. Consume it synchronously without re-entering the guest or retaining
 * it. The offset is relative to the request. An empty span returns the seed.
 *
 * @typedef {<T>(address: number, length: number,
 *     take: (state: T, offset: number, bytes: Uint8Array) => T, seed: T) => T} FoldBytes
 */

/**
 * `FoldBytes` with a piece handed as a place in the bytes it lies in, `length` of them from
 * `from`, so that a memory read where it lies makes no view of each piece. A memory without
 * it hands views, and neither number: a taker reads a piece given without them whole.
 *
 * @typedef {<T>(address: number, length: number, take: (state: T, offset: number,
 *     bytes: Uint8Array, from?: number, length?: number) => T, seed: T) => T} FoldRuns
 */

/**
 * Fill each writable piece synchronously in guest order. Neither retain a
 * piece nor re-enter the guest. By default produce all bytes. With preserve
 * the existing bytes can be edited in place and the range must be readable.
 * Offsets are relative to the request. A frame boundary can split a record.
 * @typedef {(address: number, length: number,
 *     make: (chunk: Uint8Array, offset: number) => void, preserve?: boolean) => void} WriteInto
 */

/**
 * A bounded write from a room that can be larger than its contents.
 * @typedef {(address: number, bytes: Uint8Array, from: number, length: number) => void} WriteFrom
 */

/**
 * Stores the first `count`, 1 to 4, of four dwords in a row at one look at what they go into.
 * False, and nothing stored, where that is out of the ordinary: the caller's own stores then make
 * it or say what is wrong.
 * @typedef {(address: number, count: number, a: number, b: number, c: number, d: number)
 *     => boolean} StoreWords
 */

/**
 * What the port is made over: the memory layer's api, or its accessors.
 *
 * @typedef {Object} PortMemory
 * @property {(address: number) => number} readU8
 * @property {(address: number) => number} readU16
 * @property {(address: number) => number} readU32
 * @property {(address: number, value: number) => void} writeU8
 * @property {(address: number, value: number) => void} writeU16
 * @property {(address: number, value: number) => void} writeU32
 * @property {StoreWords} [storeWords]
 * @property {(address: number, length: number) => Uint8Array} readBytes  a copy
 * @property {(address: number, length: number, pitch?: number, row?: number,
 *     scratch?: (length: number) => Uint8Array | undefined) => Uint8Array} window
 *     A reader with a synchronous consumer can offer storage for a fragmented
 *     range. Without it the caller retains the usual window lifetime.
 *     One contiguous result, valid until anything else runs.
 * @property {FoldBytes} [foldBytes]
 * @property {FoldRuns} [foldRuns]
 * @property {(address: number, length: number) => Uint8Array | null} [contiguous]
 * @property {(address: number, length: number, mode: 'read' | 'write') => void} [assert]
 * @property {WriteInto} [writeInto]
 * @property {WriteFrom} [writeFrom]
 * @property {(address: number, bytes: Uint8Array) => void} writeBytes
 * @property {(address: number, value: number, length: number) => void} fillBytes
 * @property {(to: number, from: number, length: number, checked?: boolean) => void} [copyBytes]
 *     memmove in place, optionally checking both spans first.
 * @property {(address: number, count: number, into: number[]) => void}
 *     [readF32sInto]  the memory layer's floats read with one check of their span
 * @property {(address: number, length: number, into: Uint8Array, at: number) => number}
 *     [readInto]  Copy the full span into `into` at `at` and return its length.
 *     After disposal, zero that span and return 0 so readers can tell it from live zeros.
 * @property {(address: number, count: number, into: number[]) => void} [readU32sInto]
 *     the memory layer's dwords, signed, read with one check of their span (into an
 *     Int32Array as well)
 * @property {(address: number) => number} [loadU32]  the memory layer's ordered read
 * @property {(address: number, count: number, into: { words: Int32Array, at: number })
 *     => boolean} [placedWords]
 * @property {(address: number, expected: number, value: number) => number} [compareExchangeU32]
 *     the memory layer's indivisible swap; accessors over memory no other
 *     executor shares have neither, and a plain read and write are the same there
 */

/**
 * @typedef {Object} Port
 * @property {4 | 8} pointerSize
 * @property {(address: number) => number} u8
 * @property {(address: number) => number} i8
 * @property {(address: number) => number} u16
 * @property {(address: number) => number} i16
 * @property {(address: number) => number} u32
 * @property {(address: number) => number} i32
 * @property {(address: number) => bigint} u64
 * @property {(address: number) => bigint} i64
 * @property {(address: number) => number} f32
 * @property {(address: number) => number} f64
 * @property {(address: number, count: number, into: number[]) => number[]} f32s
 *     `count` floats as numbers to compute with, into `into` from its start, which is
 *     answered; the span is checked once where the memory layer can. Floats only kept or
 *     handed on are read by `i32s` into an Int32Array over them: JavaScriptCore keeps no
 *     bits of a NaN that became a number.
 * @property {<T extends Int32Array | number[]>(address: number, count: number, into: T)
 *     => T} i32s
 *     `count` dwords, signed, into `into` from its start, which is answered: a
 *     run of words read in one call. A dword read alone above 2^30 is a number
 *     the engine makes on the heap; into an Int32Array none is made.
 * @property {(address: number) => number} ptr  a pointer of the process's width, whole
 * @property {(address: number) => number} iptr
 *     A signed value of the process's width (INT_PTR, LONG_PTR, LPARAM,
 *     LRESULT): all ones is -1 at either width, as a sentinel pointer
 *     (`(LPSTR)-1`, `I_IMAGECALLBACK`, `INVALID_HANDLE_VALUE`) is compared.
 * @property {(address: number, value: number) => void} set8  either sign: the low byte
 * @property {(address: number, value: number) => void} set16
 * @property {(address: number, value: number) => void} set32
 * @property {(address: number, count: number, a: number, b: number, c: number, d: number) => void}
 *     setWords  the first `count` of four dwords in a row, as `set32` of each after the other: a
 *     structure's fields, looked at once
 * @property {(address: number, value: bigint | number) => void} set64
 * @property {(address: number, value: number) => void} setF32
 * @property {(address: number, value: number) => void} setF64
 * @property {(address: number, value: number) => void} setPtr
 * @property {(address: number, value: number | bigint) => void} setIptr
 *     `iptr`'s value written at the process's width, its sign carried into
 *     the upper dword: -1 is all ones at either width.
 * @property {(address: number, values: ArrayLike<number>) => number} set32s
 *     Consecutive dwords; answers the address after the last, where a
 *     marshaler writes on.
 * @property {(address: number, length: number, into?: Uint8Array, at?: number) => Uint8Array}
 *     snapshot  The bytes copied, the caller's to keep: into `into` from `at`
 *     (its start by default) where it is given, which is answered, or into
 *     one new buffer.
 * @property {PortMemory['window']} view
 *     One contiguous result, possibly joined from several frames. Never kept.
 * @property {PortMemory['readInto']} [readInto]
 * @property {FoldBytes} foldBytes
 * @property {FoldRuns} foldRuns
 * @property {(address: number, length: number) => Uint8Array | null} contiguous
 *     Borrow a single run until the next guest operation. Null when a direct
 *     range is unavailable. Use foldBytes to consume separate pieces.
 * @property {PortMemory['assert']} [assertRange]
 * @property {WriteInto} writeInto
 * @property {(address: number, bytes: Uint8Array, from?: number, length?: number) => void} setBytes
 *     Write the whole view or a range of it. Check the source before reporting a write.
 * @property {(address: number, value: number, length: number) => void} fill
 * @property {(address: number, length: number,
 *     make: (chunk: Uint8Array, offset: number) => void, unit?: number) => void} setMade
 *     `length` bytes made a chunk at a time and each written as it is made:
 *     `make` fills the chunk with the bytes from `offset` on, a multiple of
 *     eight by default. Supply a unit in bytes to keep records such as DIB
 *     rows whole. A missing destination faults before the next chunk is made.
 * @property {(to: number, from: number, length: number, checked?: boolean) => void} copy
 *     Guest bytes moved within the guest, ranges overlapping or not.
 * @property {(address: number) => number} load32
 *     A dword read in order after the store it finds, against the guest's
 *     threads on other executors: a word a routine publishes with `xchg`.
 * @property {(address: number, count: number, into: { words: Int32Array, at: number })
 *     => boolean} placedWords
 *     Where `count` dwords lie together in memory shared with other threads, until the next
 *     guest operation: for several `load32` in one place, with no address made for each.
 *     False where they do not.
 * @property {(address: number, expected: number, value: number) => number} compareExchange32
 *     The dword replaced by `value` if it holds `expected`, indivisible against
 *     the guest's threads on other executors; answers what it held.
 */

/** One word a float is reinterpreted through: nothing runs between its write and its read. */
const word = new DataView(new ArrayBuffer(8));
/** The same word's bytes, a quadword stored whole. */
const wordBytes = new Uint8Array(word.buffer);

/** Dwords stored in one write (`set32s`): each by itself was a check and a number an address. */
const RUN_BYTES = 256;
const run = new DataView(new ArrayBuffer(RUN_BYTES));
const runBytes = new Uint8Array(run.buffer);

/**
 * Capacity of the shared write scratch, a multiple of eight. A consumer
 * with a dependency on an adjacent record can walk backwards in pieces
 * no larger than this without requiring a private row-sized allocation.
 */
export const MADE_BYTES = 0x10000;
/** @type {Uint8Array | undefined} */
let made;

/**
 * `length` bytes made a chunk at a time, each written as it is made (the
 * port's `setMade`, over any write of guest memory): `make` fills the chunk
 * with the bytes from `offset` on, a multiple of `unit`, and makes no other
 * bytes this way, the chunk being one for every caller. A destination that is
 * not there faults at its first chunk, before the rest is made, as Windows'
 * loop faults at its first byte not there.
 *
 * @param {(address: number, bytes: Uint8Array) => void} write
 * @param {number} address @param {number} length
 * @param {(chunk: Uint8Array, offset: number) => void} make
 * @param {number} [unit]  Keep each record in one chunk. A record wider
 *     than the shared scratch needs one reusable record of its own.
 */
export function writeMade(write, address, length, make, unit = 1){
    if (unit !== 1 && (!Number.isSafeInteger(unit) || unit <= 0 || length % unit !== 0))
    {
        throw new RangeError('Expected a whole number of records');
    }
    const scratch = unit > MADE_BYTES && length > 0 ? new Uint8Array(unit)
        : (made ??= new Uint8Array(MADE_BYTES));
    const size = unit === 1 ? scratch.length : scratch.length - scratch.length % unit;
    for (let offset = 0; offset < length; offset += size)
    {
        const chunk = scratch.subarray(0, Math.min(size, length - offset));
        make(chunk, offset);
        write(address + offset, chunk);
    }
}

/**
 * Legacy ports without writable windows reuse the bounded writer's scratch.
 * @param {FoldBytes} fold @param {Port['setBytes']} write
 * @param {number} address @param {number} length
 * @param {Parameters<WriteInto>[2]} make @param {boolean} [preserve]
 */
export function writeByParts(fold, write, address, length, make, preserve){
    writeMade(write, address, length, preserve ? (part, offset)=>{
        fold(address + offset, part.length, copyPart, part);
        make(part, offset);
    } : make);
}

/** @param {Uint8Array} chunk */
const zeros = chunk=>void chunk.fill(0);

/**
 * `length` zero bytes, written a chunk at a time: for a library handed only
 * a write, where the port's `fill` is the memory layer's own.
 *
 * @param {(address: number, bytes: Uint8Array) => void} write
 * @param {number} address @param {number} length
 */
export const writeZeros = (write, address, length)=>writeMade(write, address, length, zeros);

/**
 * memmove for memories without `copyBytes`, through windows in place: pieces no
 * longer than the distance between the ranges never overlap, taken in the order
 * that reads each byte before it is written over. A copy onto itself is copied
 * too, as Windows' memmove copies it.
 *
 * @param {FoldBytes} fold @param {PortMemory['writeBytes']} put
 * @returns {NonNullable<PortMemory['copyBytes']>}
 */
function inPlaceMover(fold, put){
    /** @param {number} address @param {number} offset @param {Uint8Array} part */
    const write = (address, offset, part)=>{
        put(address + offset, part);
        return address;
    };
    return (to, from, length)=>{
        const piece = to === from ? 0x10000 : Math.min(Math.abs(to - from), 0x10000);
        for (let done = 0; done < length;)
        {
            const size = Math.min(piece, length - done);
            const at = to <= from || to >= from + length ? done : length - done - size;
            fold(from + at, size, write, to + at);
            done += size;
        }
    };
}

/** A memory that stores no dwords at one look. @type {StoreWords} */
const noneStored = ()=>false;

/**
 * @param {PortMemory} memory
 * @param {4 | 8} [pointerSize]
 * @returns {Port}
 */
export function createPort(memory, pointerSize = 4){
    const { readU8, readU16, readU32, writeU8, writeU16, writeU32, writeBytes, readF32sInto,
        readU32sInto, readInto, storeWords = noneStored } = memory;
    const wide = pointerSize === 8;
    // The graphics mirror is lent by 4 KiB page. Keep each fallback window
    // inside one page even for an unaligned first byte.
    /** @type {FoldBytes} */
    const foldBytes = memory.foldBytes ?? ((address, length, take, seed)=>{
        for (let done = 0; done < length;)
        {
            const size = Math.min(0x1000 - (address + done) % 0x1000, length - done);
            seed = take(seed, done, memory.window(address + done, size));
            done += size;
        }
        return seed;
    });
    /** @type {Port['setBytes']} */
    const store = (address, bytes, from = 0, length = bytes.length - from)=>{
        if (from !== 0 || length !== bytes.length)
        {
            if (!Number.isSafeInteger(from) || !Number.isSafeInteger(length)
                || from < 0 || length < 0 || from + length > bytes.length)
            {
                throw new RangeError('write source too small');
            }
            if (memory.writeFrom)
            {
                memory.writeFrom(address, bytes, from, length);
                return;
            }
            bytes = bytes.subarray(from, from + length);
        }
        writeBytes(address, bytes);
    };
    /**
     * A quadword stored in one write, as the processor's one store: one that
     * faults on its second half writes nothing of its first.
     *
     * @param {number} address @param {number} low @param {number} high
     */
    const set64 = (address, low, high)=>{
        if (storeWords(address, 2, low, high, 0, 0))
        {
            return;
        }
        word.setUint32(0, low, true);
        word.setUint32(4, high, true);
        store(address, wordBytes);
    };
    /** @type {Port} */
    const port = {
        pointerSize,
        u8: readU8,
        i8: address=>readU8(address) << 24 >> 24,
        u16: readU16,
        i16: address=>readU16(address) << 16 >> 16,
        u32: readU32,
        i32: address=>readU32(address) | 0,
        u64: address=>BigInt(readU32(address)) | BigInt(readU32(address + 4)) << 32n,
        i64: address=>BigInt.asIntN(64, port.u64(address)),
        f32: address=>{
            word.setUint32(0, readU32(address), true);
            return word.getFloat32(0, true);
        },
        f64: address=>{
            word.setUint32(0, readU32(address), true);
            word.setUint32(4, readU32(address + 4), true);
            return word.getFloat64(0, true);
        },
        i32s: readU32sInto
            ? (address, count, into)=>{
                readU32sInto(address, count, /** @type {number[]} */ (/** @type {unknown} */ (into)));
                return into;
            }
            : (address, count, into)=>{
                for (let at = 0; at < count; at++)
                {
                    into[at] = readU32(address + at * 4) | 0;
                }
                return into;
            },
        f32s: readF32sInto
            ? (address, count, into)=>{
                readF32sInto(address, count, into);
                return into;
            }
            : (address, count, into)=>{
                for (let at = 0; at < count; at++)
                {
                    into[at] = port.f32(address + at * 4);
                }
                return into;
            },
        ptr: wide ? address=>readU32(address) + readU32(address + 4) * 2 ** 32 : readU32,
        // Signed apart from `ptr`: an address is never negative, and the one
        // pointer all ones names is no address but the sentinel, which `ptr`
        // would read as 2^64 and `setPtr` could not write back.
        iptr: wide ? address=>readU32(address) + (readU32(address + 4) | 0) * 2 ** 32
            : address=>readU32(address) | 0,
        set8: writeU8,
        set16: writeU16,
        set32: writeU32,
        setWords: (address, count, a, b, c, d)=>{
            if (storeWords(address, count, a, b, c, d))
            {
                return;
            }
            const length = count * 4;
            if (length > 4 && address % 0x1000 + length <= 0x1000)
            {
                // In one page none faults with a part of them written.
                run.setInt32(0, a, true);
                run.setInt32(4, b, true);
                run.setInt32(8, c, true);
                run.setInt32(12, d, true);
                store(address, runBytes, 0, length);
                return;
            }
            writeU32(address, a);
            count > 1 && writeU32(address + 4, b);
            count > 2 && writeU32(address + 8, c);
            count > 3 && writeU32(address + 12, d);
        },
        set64: (address, value)=>{
            const whole = BigInt.asUintN(64, BigInt(value));
            set64(address, Number(whole & 0xffffffffn), Number(whole >> 32n));
        },
        setF32: (address, value)=>{
            word.setFloat32(0, value, true);
            writeU32(address, word.getUint32(0, true));
        },
        setF64: (address, value)=>{
            word.setFloat64(0, value, true);
            set64(address, word.getUint32(0, true), word.getUint32(4, true));
        },
        // A negative value is a dword some bitwise operator made signed and
        // names the same address; its upper dword is the value's own, never
        // left as it was.
        setPtr: wide
            ? (address, value)=>{
                const whole = value < 0 ? value >>> 0 : value;
                set64(address, whole % 2 ** 32, Math.floor(whole / 2 ** 32));
            }
            : writeU32,
        setIptr: wide
            ? (address, value)=>{
                if (typeof value === 'bigint')
                {
                    set64(address, Number(BigInt.asUintN(32, value)),
                        Number(BigInt.asUintN(32, value >> 32n)));
                    return;
                }
                const high = Math.floor(value / 2 ** 32);
                set64(address, value - high * 2 ** 32, high);
            }
            : (address, value)=>writeU32(address, lowDword(value)),
        set32s: (address, values)=>{
            const bytes = values.length * 4;
            for (let from = 0; from < bytes;)
            {
                // Past 2^30 an address is an object to V8, and one made anew one more.
                const start = from === 0 ? address : address + from;
                // No run leaves its page, so none faults with a part of it written.
                const room = 0x1000 - start % 0x1000;
                const length = Math.min(RUN_BYTES, bytes - from, room & ~3);
                if (length <= 4)
                {
                    // A mask such as all ones goes as -1: whole it is a number made to pass it.
                    writeU32(start, values[from / 4] | 0);
                    from += 4;
                    continue;
                }
                for (let at = 0; at < length; at += 4)
                {
                    run.setInt32(at, values[(from + at) / 4] | 0, true);
                }
                store(start, runBytes, 0, length);
                from += length;
            }
            return address + bytes;
        },
        snapshot: (address, length, into, at = 0)=>{
            if (!into)
            {
                return memory.readBytes(address, length);
            }
            if (at + length > into.length)
            {
                throw new RangeError('snapshot destination too small');
            }
            if (length > 0)
            {
                if (readInto)
                {
                    readInto(address, length, into, at);
                }
                else
                {
                    foldBytes(address, length, copyPart, at ? into.subarray(at) : into);
                }
            }
            return into;
        },
        readInto,
        foldBytes,
        foldRuns: memory.foldRuns ?? foldBytes,
        assertRange: memory.assert,
        contiguous: memory.contiguous ?? ((address, length)=>
            !memory.foldBytes && length <= 0x1000 - (address >>> 0) % 0x1000
                ? memory.window(address, length) : null),
        view: memory.window,
        setBytes: store,
        writeInto: memory.writeInto ?? ((address, length, make, preserve)=>
            writeByParts(foldBytes, writeBytes, address, length, make, preserve)),
        fill: memory.fillBytes,
        setMade: (address, length, make, unit)=>writeMade(writeBytes, address, length, make, unit),
        // In place, as memmove (`copyBytes`): no copy of the bytes on the host.
        copy: memory.copyBytes ?? inPlaceMover(foldBytes, writeBytes),
        load32: memory.loadU32 ?? readU32,
        placedWords: memory.placedWords ?? (()=>false),
        compareExchange32: memory.compareExchangeU32 ?? ((address, expected, value)=>{
            const was = readU32(address);
            if (was === expected >>> 0)
            {
                writeU32(address, value);
            }
            return was;
        }),
    };
    return port;
}

/**
 * What `observed` tells of each access, by its address and length: a read
 * before it answers, a write before it is made and once it is.
 *
 * @typedef {Object} Observer
 * @property {(address: number, length: number) => void} [read]
 * @property {(address: number, length: number) => void} [writing]
 * @property {(address: number, length: number) => void} [wrote]  not told of a write that
 *     faulted
 */

/** @returns {void} */
const unseen = ()=>{};

/**
 * Accessors over a port that tell `observer` of each access, for a port made
 * over them (`createPort`): a recording of a device's calls sends the played
 * side what the device read of the program's memory and what it wrote there.
 * It is told an address and a length and takes the bytes itself only where
 * it needs them, so a dword read through such a port makes nothing. Not a
 * second port: the accesses are the port's own, each told once.
 *
 * @param {Port} port @param {Observer} observer
 * @returns {PortMemory}
 */
export function observed(port, { read = unseen, writing = unseen, wrote = unseen }){
    const { readInto, assertRange } = port;
    /** @type {Port['setBytes']} */
    const store = (address, bytes, from = 0, length = bytes.length - from)=>{
        writing(address, length);
        port.setBytes(address, bytes, from, length);
        wrote(address, length);
    };
    return {
        readU8: address=>{
            read(address, 1);
            return port.u8(address);
        },
        readU16: address=>{
            read(address, 2);
            return port.u16(address);
        },
        readU32: address=>{
            read(address, 4);
            return port.u32(address);
        },
        writeU8: (address, value)=>{
            writing(address, 1);
            port.set8(address, value);
            wrote(address, 1);
        },
        writeU16: (address, value)=>{
            writing(address, 2);
            port.set16(address, value);
            wrote(address, 2);
        },
        writeU32: (address, value)=>{
            writing(address, 4);
            port.set32(address, value);
            wrote(address, 4);
        },
        readBytes: (address, length)=>{
            read(address, length);
            return port.snapshot(address, length);
        },
        foldBytes: (address, length, take, seed)=>{
            read(address, length);
            return port.foldBytes(address, length, take, seed);
        },
        foldRuns: (address, length, take, seed)=>{
            read(address, length);
            return port.foldRuns(address, length, take, seed);
        },
        contiguous: (address, length)=>{
            const bytes = port.contiguous(address, length);
            if (bytes !== null)
            {
                read(address, length);
            }
            return bytes;
        },
        window: (address, length)=>{
            read(address, length);
            return port.view(address, length);
        },
        // Whoever checks a range it does not copy has another side read it (`verifyGuestRange`).
        assert: assertRange && ((address, length, mode)=>{
            if (mode !== 'write')
            {
                read(address, length);
            }
            assertRange(address, length, mode);
        }),
        writeBytes: store,
        writeFrom: store,
        writeInto: (address, length, make, preserve)=>{
            if (preserve)
            {
                read(address, length);
            }
            writing(address, length);
            port.writeInto(address, length, make, preserve);
            wrote(address, length);
        },
        fillBytes: (address, value, length)=>{
            writing(address, length);
            port.fill(address, value, length);
            wrote(address, length);
        },
        // The port's own memmove, one access as memory makes it: rebuilt from small
        // pieces, a fault in a later piece left the earlier ones written.
        copyBytes: (to, from, length, checked)=>{
            read(from, length);
            writing(to, length);
            port.copy(to, from, length, checked);
            wrote(to, length);
        },
        readF32sInto: (address, count, into)=>{
            read(address, count * 4);
            port.f32s(address, count, into);
        },
        readU32sInto: (address, count, into)=>{
            read(address, count * 4);
            port.i32s(address, count, into);
        },
        readInto: readInto && ((address, length, into, at)=>{
            read(address, length);
            return readInto(address, length, into, at);
        }),
        loadU32: address=>{
            read(address, 4);
            return port.load32(address);
        },
        placedWords: (address, count, into)=>{
            read(address, count * 4);
            return port.placedWords(address, count, into);
        },
        // Told as a write whether it swapped or not: the dword is as it is after either way.
        compareExchangeU32: (address, expected, value)=>{
            read(address, 4);
            writing(address, 4);
            const was = port.compareExchange32(address, expected, value);
            wrote(address, 4);
            return was;
        },
    };
}

/**
 * @param {Uint8Array | number} left @param {number} offset @param {Uint8Array} right
 * @returns {Uint8Array | number}
 */
function compareRight(left, offset, right){
    if (typeof left === 'number')
    {
        return left;
    }
    for (let i = 0; i < right.length; i++)
    {
        const difference = left[offset + i] - right[i];
        if (difference)
        {
            // The sign gives the order, the magnitude the one-based mismatch.
            return Math.sign(difference) * (offset + i + 1);
        }
    }
    return left;
}

/**
 * The two ranges can start at different offsets in their frames. Compare
 * each left piece against just its own range on the right, synchronously.
 * @param {{ fold: FoldBytes, right: number, order: number }} state
 * @param {number} offset @param {Uint8Array} left
 */
function compareLeft(state, offset, left){
    if (!state.order)
    {
        const result = state.fold(state.right + offset, left.length, compareRight,
            /** @type {Uint8Array | number} */ (left));
        if (typeof result === 'number')
        {
            state.order = Math.sign(result) * (offset + Math.abs(result));
        }
    }
    return state;
}

/**
 * Compare two guest ranges as unsigned bytes, without joining either.
 * @param {FoldBytes} fold @param {number} left @param {number} right @param {number} length
 */
export function compareGuestBytes(fold, left, right, length){
    return length ? Math.sign(fold(left, length, compareLeft, { fold, right, order: 0 }).order)
        : 0;
}

/**
 * The number of equal leading bytes, including matches over different frame boundaries.
 * @param {FoldBytes} fold @param {number} left @param {number} right @param {number} length
 */
export function matchingGuestBytes(fold, left, right, length){
    const order = length ? fold(left, length, compareLeft, { fold, right, order: 0 }).order : 0;
    return order ? Math.abs(order) - 1 : length;
}

/**
 * @param {ArrayLike<number> | null} wanted @param {number} offset @param {Uint8Array} part
 * @returns {ArrayLike<number> | null}
 */
function matchPart(wanted, offset, part){
    if (wanted)
    {
        for (let i = 0; i < part.length; i++)
        {
            if (wanted[offset + i] !== part[i])
            {
                return null;
            }
        }
    }
    return wanted;
}

/**
 * Compare guest bytes to an existing constant or encoded field.
 * @param {FoldBytes} fold @param {number} address @param {ArrayLike<number>} wanted
 */
export function guestBytesEqual(fold, address, wanted){
    return fold(address, wanted.length, matchPart,
        /** @type {ArrayLike<number> | null} */ (wanted)) !== null;
}

function checkPiece(){
    return undefined;
}

/**
 * Validate without materialising a view. Raw adapters can read their pieces but
 * cannot preflight writes, which still check access as they go.
 * @param {Pick<Port, 'foldBytes' | 'assertRange'>} guest
 * @param {number} address @param {number} length @param {'read' | 'write'} [mode]
 */
export function verifyGuestRange(guest, address, length, mode = 'read'){
    if (guest.assertRange)
    {
        guest.assertRange(address < 0 ? address >>> 0 : address, length, mode);
    }
    else if (mode === 'read')
    {
        guest.foldBytes(address, length, checkPiece, undefined);
    }
}

/**
 * Convert whole records with bounded setMade scratch. Read only the
 * corresponding input records per call and do not nest scratch writes.
 * On expansion, write forwards up to the crossing, then backwards from
 * the end. On shrink, round the crossing down and write the suffix first.
 * @param {Port} guest @param {number} source @param {number} target @param {number} count
 * @param {number} input @param {number} output
 * @param {(bytes: Uint8Array, first: number) => void} make
 */
export function transformGuestRecords(guest, source, target, count, input, output, make){
    if (!Number.isSafeInteger(input) || !Number.isSafeInteger(output) || input < 1
        || output < 1 || output > MADE_BYTES || !Number.isSafeInteger(count * input)
        || !Number.isSafeInteger(count * output) || !Number.isSafeInteger(count) || count < 0)
    {
        throw new RangeError('Expected whole guest records');
    }
    if (!count)
    {
        return;
    }
    const from = source < 0 ? source >>> 0 : source;
    const to = target < 0 ? target >>> 0 : target;
    verifyGuestRange(guest, from, count * input);
    verifyGuestRange(guest, to, count * output, 'write');

    let forward = 0;
    let end = count;
    if (to < from + count * input && from < to + count * output)
    {
        if (input < output)
        {
            end = Math.max(0, Math.min(count, Math.floor((from - to) / (output - input))));
        }
        else if (to > from)
        {
            forward = input === output ? count : Math.min(count,
                Math.floor((to - from) / (input - output)));
        }
    }

    let first = forward;
    /** @param {Uint8Array} bytes @param {number} offset */
    const fill = (bytes, offset)=>make(bytes, first + offset / output);
    if (end > forward)
    {
        guest.setMade(to + forward * output, (end - forward) * output, fill, output);
    }
    const capacity = Math.floor(MADE_BYTES / output);
    let next = forward || count;
    const stop = forward ? 0 : end;
    while (next > stop)
    {
        first = Math.max(stop, next - capacity);
        guest.setMade(to + first * output, (next - first) * output, fill, output);
        next = first;
    }
}

/**
 * A read-only little-endian structure read by its address, a field at a time. Keep the
 * bounds of the structure, even where more memory follows it in the region.
 * @private
 */
class PlacedFields {
    /** @param {Port} port @param {number} base @param {number} length */
    constructor(port, base, length){
        this.port = port;
        this.base = base;
        this.byteLength = length;
    }

    /** @param {number} offset @param {number} width @param {true} little */
    at(offset, width, little){
        if (!little || !Number.isSafeInteger(offset) || offset < 0
            || offset + width > this.byteLength)
        {
            throw new RangeError('Expected a little-endian field within the guest structure');
        }
        return this.base + offset;
    }

    /** The first `length` bytes of the structure copied. @param {Uint8Array} out @param {number} to @param {number} length */
    copyInto(out, to, length){
        this.at(0, length, true);
        this.port.snapshot(this.base, length, out, to);
    }

    /** @param {number} offset */
    getUint8(offset){ return this.port.u8(this.at(offset, 1, true)); }
    /** @param {number} offset */
    getInt8(offset){ return this.port.i8(this.at(offset, 1, true)); }

    /** @param {number} offset @param {boolean} little */
    getUint16(offset, little){
        const value = this.port.u16(this.at(offset, 2, true));
        return little ? value : (value >>> 8 | value << 8) & 0xffff;
    }

    /** @param {number} offset @param {true} little */
    getInt16(offset, little){
        return this.port.i16(this.at(offset, 2, little));
    }

    /** @param {number} offset @param {boolean} little */
    getUint32(offset, little){
        const value = this.port.u32(this.at(offset, 4, true));
        return little ? value : (value >>> 24 | (value >>> 8 & 0xff00)
            | (value & 0xff00) << 8 | value << 24) >>> 0;
    }

    /** @param {number} offset @param {true} little */
    getInt32(offset, little){
        return this.port.i32(this.at(offset, 4, little));
    }

    /** @param {number} offset @param {true} little */
    getBigUint64(offset, little){
        return this.port.u64(this.at(offset, 8, little));
    }

    /** @param {number} offset @param {true} little */
    getBigInt64(offset, little){
        return this.port.i64(this.at(offset, 8, little));
    }

    /** @param {number} offset @param {true} little */
    getFloat32(offset, little){
        return this.port.f32(this.at(offset, 4, little));
    }

    /** @param {number} offset @param {true} little */
    getFloat64(offset, little){
        return this.port.f64(this.at(offset, 8, little));
    }
}

/**
 * A little-endian unsigned field with zero padding past the end of a record.
 * The record may end halfway through a value, even in a larger mapping.
 * @param {GuestFields} view @param {number} at @param {1 | 2 | 4} size
 */
export function paddedUnsigned(view, at, size){
    if (at + size <= view.byteLength)
    {
        return size === 4 ? view.getUint32(at, true)
            : size === 2 ? view.getUint16(at, true) : view.getUint8(at);
    }
    let value = 0;
    for (let i = 0; at + i < view.byteLength; i++)
    {
        value |= view.getUint8(at + i) << (i * 8);
    }
    return value >>> 0;
}

/** @param {GuestFields} view @param {number} at */
export function paddedBigUnsigned(view, at){
    return at + 8 <= view.byteLength ? view.getBigUint64(at, true)
        : BigInt(paddedUnsigned(view, at, 4)) | (BigInt(paddedUnsigned(view, at + 4, 4)) << 32n);
}

/** @typedef {DataView | PlacedFields} GuestFields */

/** From so many bytes a structure is a table walked whole, and a view of it pays. */
const VIEWED_FROM = 2048;

/**
 * Borrow a structure for a synchronous parse. Unsigned 16/32-bit fields
 * support either byte order. Other multi-byte fields are little-endian.
 * A short one is read by its address: Safari weighs each view of the shared
 * memory, however short, as the whole of it.
 * @param {Port} port @param {number} address @param {number} length
 * @returns {GuestFields}
 */
export function guestFields(port, address, length){
    const base = address < 0 ? address >>> 0 : address;
    const bytes = length >= VIEWED_FROM ? port.contiguous(base, length) : null;
    if (bytes)
    {
        return new DataView(bytes.buffer, bytes.byteOffset, length);
    }
    verifyGuestRange(port, base, length);
    return new PlacedFields(port, base, length);
}

/** @param {Uint8Array} out @param {number} offset @param {Uint8Array} bytes */
function copyPart(out, offset, bytes){
    writeRange(out, offset, bytes);
    return out;
}

/**
 * Write a contiguous range into existing bytes. Identical windows need
 * no work. TypedArray.set handles both directions of partial overlap.
 *
 * @param {Uint8Array} out @param {number} at @param {Uint8Array} bytes
 */
export function writeRange(out, at, bytes){
    if (out.buffer === bytes.buffer && at >= 0 && at + bytes.byteLength <= out.byteLength
        && out.byteOffset + at === bytes.byteOffset)
    {
        return;
    }
    out.set(bytes, at);
}

/**
 * Take private ownership before a borrowed span outlives its source. Use
 * plain typed-array semantics even for a view whose slice aliases its bytes.
 * @param {Uint8Array} bytes @param {number} [from] @param {number} [end]
 */
export function ownedBytes(bytes, from = 0, end = bytes.length){
    const plain = bytes.constructor === Uint8Array ? bytes
        : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return plain.slice(from, end);
}

/**
 * A port over a host buffer, its offsets the addresses: for a structure put
 * together before it is written whole (`system/layout.js`), read and written
 * by the same calls as the guest's memory.
 *
 * @param {Uint8Array} bytes
 * @param {4 | 8} [pointerSize]
 * @returns {Port}
 */
export function bufferPort(bytes, pointerSize = 4){
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return createPort({
        readU8: at=>view.getUint8(at),
        readU16: at=>view.getUint16(at, true),
        readU32: at=>view.getUint32(at, true),
        writeU8: (at, value)=>view.setUint8(at, value & 0xff),
        writeU16: (at, value)=>view.setUint16(at, value & 0xffff, true),
        writeU32: (at, value)=>view.setUint32(at, value >>> 0, true),
        readBytes: (at, length)=>ownedBytes(bytes, at, at + length),
        contiguous: (at, length)=>bytes.subarray(at, at + length),
        window: (at, length)=>bytes.subarray(at, at + length),
        writeInto: (at, length, make)=>{
            if (at < 0 || length < 0 || at + length > bytes.length)
            {
                throw new RangeError('write outside the supplied bytes');
            }
            if (length)
            {
                make(bytes.subarray(at, at + length), 0);
            }
        },
        writeBytes: (at, data)=>writeRange(bytes, at, data),
        writeFrom: (at, data, from, length)=>{
            if (at < 0 || at + length > bytes.length)
            {
                throw new RangeError('write outside the supplied bytes');
            }
            for (let k = 0; k < length; k++)
            {
                bytes[at + k] = data[from + k];
            }
        },
        fillBytes: (at, value, length)=>void bytes.fill(value, at, at + length),
        copyBytes: (to, from, length)=>void bytes.copyWithin(to, from, from + length),
    }, pointerSize);
}
