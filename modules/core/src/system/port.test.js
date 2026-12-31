/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bufferPort, compareGuestBytes, createPort, guestBytesEqual, guestFields,
    paddedUnsigned, paddedBigUnsigned,
    matchingGuestBytes, observed, ownedBytes, transformGuestRecords, verifyGuestRange,
    writeRange } from './port.js';

/**
 * A memory without `copyBytes` whose reads into a new array fail the test: the
 * port's `copy` has to move the bytes through windows in place.
 *
 * @param {Uint8Array} bytes
 */
const windowsOnly = bytes=>createPort({
    readU8: at=>bytes[at], readU16: ()=>0, readU32: ()=>0,
    writeU8: (at, value)=>void (bytes[at] = value), writeU16: ()=>{}, writeU32: ()=>{},
    readBytes: ()=>assert.fail('copy read the bytes into a new array'),
    window: (at, length)=>bytes.subarray(at, at + length),
    writeBytes: (at, data)=>bytes.set(data, at),
    fillBytes: ()=>{},
});

test('a write from a room checks the source and reports only the destination span', ()=>{
    const bytes = new Uint8Array(8).fill(7);
    /** @type {number[]} */
    const changes = [];
    const port = createPort(observed(windowsOnly(bytes), {
        writing: (at, length)=>void changes.push(at, length),
        wrote: (at, length)=>void changes.push(at, length),
    }));
    const data = Uint8Array.of(1, 2, 3, 4, 5);
    port.setBytes(2, data, 1, 3);
    assert.deepEqual([...bytes], [7, 7, 2, 3, 4, 7, 7, 7]);
    assert.throws(()=>port.setBytes(2, data, 3, 3), RangeError);
    assert.throws(()=>port.setBytes(2, data, -1, 1), RangeError);
    assert.deepEqual(changes, [2, 3, 2, 3]);
    port.setBytes(0, data, 3);
    assert.deepEqual([...bytes], [4, 5, 2, 3, 4, 7, 7, 7]);
    assert.deepEqual(changes.slice(-4), [0, 2, 0, 2]);
});

test('an owned range stays private even on an aliasing buffer subclass', ()=>{
    const shared = new Uint8Array(new SharedArrayBuffer(7));
    shared.set([1, 2, 3, 4], 2);
    const input = shared.subarray(2, 6);
    const owned = ownedBytes(input);
    assert.ok(owned.buffer instanceof ArrayBuffer);
    const node = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
    const snapshot = bufferPort(node).snapshot(1, 2);
    shared.fill(0);
    assert.deepEqual([...owned], [1, 2, 3, 4]);
    assert.deepEqual([...snapshot], [2, 3]);
    assert.equal(snapshot.buffer.byteLength, 2);
});

test('a snapshot into existing storage consumes native pieces under one observed read', ()=>{
    const source = Uint8Array.of(7, 8, 9);
    const memory = observed(windowsOnly(source), {});
    memory.window = ()=>assert.fail('joined a range');
    memory.foldBytes = (address, length, take, seed)=>{
        assert.equal(address, 0);
        assert.equal(length, 3);
        return take(take(seed, 0, source.subarray(0, 1)), 1, source.subarray(1));
    };
    /** @type {number[][]} */
    const reads = [];
    const port = createPort(observed(createPort(memory), {
        read: (at, length)=>void reads.push([at, length]),
    }));
    const destination = Uint8Array.of(5, 5, 5, 5, 5);
    assert.throws(()=>port.snapshot(0, 3, destination.subarray(1, 3)), RangeError);
    assert.deepEqual([...destination], [5, 5, 5, 5, 5]);
    const into = destination.subarray(1);
    assert.equal(port.snapshot(0, 3, into), into);
    assert.deepEqual([...destination], [5, 7, 8, 9, 5]);
    assert.deepEqual(reads, [[0, 3]]);
});

test('dwords read as a run are the dwords read alone, signed, under one observed read', ()=>{
    const bytes = new Uint8Array(16);
    const words = new DataView(bytes.buffer);
    const values = [0x3f800000, 0xbf800000, 0x40000000, 0xffffffff];
    values.forEach((value, at)=>words.setUint32(at * 4, value, true));
    const plain = {
        readU8: (/** @type {number} */ at)=>bytes[at], readU16: ()=>0,
        readU32: (/** @type {number} */ at)=>words.getUint32(at, true),
        writeU8: ()=>{}, writeU16: ()=>{}, writeU32: ()=>{}, readBytes: ()=>new Uint8Array(0),
        window: (/** @type {number} */ at, /** @type {number} */ length)=>
            bytes.subarray(at, at + length),
        writeBytes: ()=>{}, fillBytes: ()=>{},
    };
    /** @type {number[]} */
    const runs = [];
    const inOneCall = createPort({ ...plain,
        readU32: ()=>assert.fail('a dword read alone'),
        readU32sInto: (/** @type {number} */ address, /** @type {number} */ count,
            /** @type {Int32Array | number[]} */ into)=>
        {
            runs.push(count);
            for (let word = 0; word < count; word++)
            {
                into[word] = words.getInt32(address + word * 4, true);
            }
        } });
    const signed = values.map(value=>value | 0);
    // Without the memory's own run, the port reads a dword at a time; either way the same.
    for (const port of [createPort(plain), inOneCall])
    {
        const into = new Int32Array(4);
        assert.equal(port.i32s(0, 4, into), into);
        assert.deepEqual([...into], signed);
    }
    assert.deepEqual(runs, [4]);
    /** @type {number[][]} */
    const reads = [];
    const watched = createPort(observed(inOneCall,
        { read: (at, length)=>void reads.push([at, length]) }));
    assert.deepEqual([...watched.i32s(4, 3, new Int32Array(3))], signed.slice(1));
    assert.deepEqual(reads, [[4, 12]]);
});

test('copy falls back to native frame runs even when the ranges overlap', ()=>{
    for (const [to, from] of [[3, 0], [0, 3], [0, 12], [0, 0]])
    {
        const bytes = Uint8Array.from({ length: 24 }, (_, i)=>i);
        const expected = bytes.slice();
        expected.copyWithin(to, from, from + 12);
        const memory = observed(windowsOnly(bytes), {});
        memory.copyBytes = undefined;
        memory.window = ()=>assert.fail('joined a range');
        memory.foldBytes = (address, length, take, seed)=>{
            for (let i = 0; i < length; i++)
            {
                seed = take(seed, i, bytes.subarray(address + i, address + i + 1));
            }
            return seed;
        };
        createPort(memory).copy(to, from, 12);
        assert.deepEqual(bytes, expected);
    }
});

test('copy without copyBytes moves overlapping ranges in place, either way', ()=>{
    for (const [to, from, length] of [[2, 0, 20], [0, 3, 20], [1, 0, 30], [0, 1, 30], [5, 5, 4]])
    {
        const bytes = Uint8Array.from({ length: 40 }, (_, at)=>at + 1);
        const expected = bytes.slice();
        expected.copyWithin(to, from, from + length);
        windowsOnly(bytes).copy(to, from, length);
        assert.deepEqual(bytes, expected, `copy(${to}, ${from}, ${length})`);
    }
});

test('a snapshot into a block of the caller\'s reads a 4 KiB page at a time', ()=>{
    // A memory whose bytes lie in pieces - the graphics worker's mirror, partly lent and
    // partly sent - copies a window over more than one of them before handing it out.
    const bytes = Uint8Array.from({ length: 0x4000 }, (_, at)=>at * 13);
    /** @type {[number, number][]} */
    const windows = [];
    const port = createPort({
        readU8: ()=>0, readU16: ()=>0, readU32: ()=>0,
        writeU8: ()=>{}, writeU16: ()=>{}, writeU32: ()=>{},
        readBytes: ()=>assert.fail('read into a new array'),
        window: (at, length)=>{
            windows.push([at, length]);
            return bytes.subarray(at, at + length);
        },
        writeBytes: ()=>{}, fillBytes: ()=>{},
    });
    const into = new Uint8Array(0x2400);
    assert.equal(port.snapshot(0xe00, 0x2400, into), into);
    assert.deepEqual(into, bytes.subarray(0xe00, 0x3200));
    assert.deepEqual(windows, [[0xe00, 0x200], [0x1000, 0x1000], [0x2000, 0x1000],
        [0x3000, 0x200]]);
});

test('range writes skip identical windows and preserve partial overlap in either direction', ()=>{
    const data = Uint8Array.of(1, 2, 3, 4, 5);
    const target = data.subarray(1);
    target.set = ()=>assert.fail('the source is already in place');
    writeRange(target, 1, data.subarray(2, 4));
    writeRange(data, 1, data.subarray(0, 4));
    assert.deepEqual([...data], [1, 1, 2, 3, 4]);
    writeRange(data, 0, data.subarray(1));
    assert.deepEqual([...data], [1, 2, 3, 4, 4]);
    assert.throws(()=>writeRange(data.subarray(0, 2), 0, data), RangeError);
});

test('a direct read that declines leaves the observer to the actual reader', ()=>{
    const source = new Uint8Array(0x2000);
    /** @type {number[][]} */
    const reads = [];
    const port = createPort(observed(windowsOnly(source), {
        read: (at, length)=>void reads.push([at, length]),
    }));
    assert.equal(port.contiguous(4095, 2), null);
    assert.deepEqual(reads, []);
    verifyGuestRange(port, 4095, 2);
    assert.deepEqual(reads, [[4095, 2]]);
    assert.equal(port.contiguous(4095, 1)?.buffer, source.buffer);
    assert.deepEqual(reads, [[4095, 2], [4095, 1]]);
    assert.equal(bufferPort(source).contiguous(4095, 2)?.buffer, source.buffer);
});

test('both the order and matching byte count survive unequal frame boundaries', ()=>{
    const bytes = new Uint8Array(0x6000);
    const { foldBytes } = windowsOnly(bytes);
    const a = 0xffe;
    const b = 0x3ffb;
    const size = 0x1800;
    for (const offset of [0, 1, 2, 4, 5, 9, 0x1000, 0x1002, 0x1005, size - 1])
    {
        bytes[b + offset] = 123;
        assert.equal(matchingGuestBytes(foldBytes, a, b, size), offset);
        assert.equal(matchingGuestBytes(foldBytes, b, a, size), offset);
        assert.equal(compareGuestBytes(foldBytes, a, b, size), -1);
        assert.equal(compareGuestBytes(foldBytes, b, a, size), 1);
        bytes[b + offset] = 0;
    }
    assert.equal(matchingGuestBytes(foldBytes, a, b, size), size);
    assert.equal(matchingGuestBytes(foldBytes, a, b, 0), 0);
    assert.equal(compareGuestBytes(foldBytes, a, b, size), 0);
    assert.equal(guestBytesEqual(foldBytes, a, [0, 0, 0]), true);
    assert.equal(guestBytesEqual(foldBytes, a, [0, 0, 1]), false);
});

test('a structure is viewed only where it is long', ()=>{
    const port = bufferPort(Uint8Array.from({ length: 4096 }, (_, i)=>i * 7));
    assert.ok(guestFields(port, 8, 2048) instanceof DataView);
    const short = /** @type {any} */ (guestFields({ ...port,
        contiguous: ()=>assert.fail('a view of a short structure'),
        view: ()=>assert.fail('joined a structure') }, 8, 2047));
    const out = new Uint8Array(12);
    short.copyInto(out, 2, 9);
    assert.deepEqual([...out], [0, 0, ...Array.from({ length: 9 }, (_, i)=>(i + 8) * 7 & 255), 0]);
    assert.throws(()=>short.copyInto(out, 0, 2048), RangeError);
});

test('structure fields read by address match a view without widening reads past its end', ()=>{
    const bytes = Uint8Array.from({ length: 64 }, (_, i)=>i * 13);
    const port = bufferPort(bytes);
    const direct = new DataView(bytes.buffer, 7, 31);
    const split = guestFields({ ...port, contiguous: ()=>assert.fail('a view'),
        view: ()=>assert.fail('joined a structure') }, 7, 31);
    assert.equal(split.byteLength, 31);
    for (const get of /** @type {const} */ (['getUint16', 'getInt16', 'getUint32', 'getInt32',
        'getBigUint64', 'getBigInt64', 'getFloat32', 'getFloat64']))
    {
        for (let at = 0; at < 24; at++)
        {
            assert.equal(split[get](at, true), direct[get](at, true));
        }
        assert.throws(()=>split[get](30, true), RangeError);
    }
    for (let i = 0; i < 28; i++)
    {
        assert.equal(split.getUint16(i, false), direct.getUint16(i, false));
        assert.equal(split.getUint32(i, false), direct.getUint32(i, false));
    }
    for (let i = 23; i <= 31; i++)
    {
        let expected = 0n;
        for (let j = 30; j >= i; j--)
        {
            expected = expected * 256n + BigInt(direct.getUint8(j));
        }
        assert.equal(paddedBigUnsigned(split, i), expected);
        assert.equal(paddedUnsigned(split, i, 4), Number(expected & 0xffffffffn));
        assert.equal(paddedUnsigned(split, i, 2), Number(expected & 0xffffn));
    }
    assert.equal(split.getUint8(30), direct.getUint8(30));
    assert.equal(split.getInt8(1), direct.getInt8(1));
    assert.throws(()=>split.getUint8(31), RangeError);
    assert.throws(()=>split.getUint8(-1), RangeError);
});

test('record conversion over its own input works either side of the crossing', ()=>{
    const count = 100003;
    for (const [input, output] of [[1, 2], [2, 1], [4, 2], [2, 2], [2, 5], [5, 2]])
    {
        const span = Math.abs(input - output) || 1;
        const pivot = span * 43001 + 1;
        for (const shift of [0, -3, 5, pivot, -pivot, -count * output, count * input])
        {
            const from = 8 + Math.max(-shift, 0);
            const to = from + shift;
            const size = Math.max(from + count * input, to + count * output);
            const bytes = new Uint8Array(size + 8);
            for (let i = 0; i < bytes.length; i++)
            {
                bytes[i] = (i * 13 + (i >>> 9)) % 251;
            }
            const expected = bytes.slice();
            /** @param {Uint8Array} dst @param {number} first */
            const convert = (dst, first)=>{
                for (let i = 0; i < dst.length; i++)
                {
                    const at = from + (first + Math.floor(i / output)) * input;
                    dst[i] = bytes[at] ^ bytes[at + input - 1] ^ bytes[at] * 3 ^ (i % output);
                }
            };
            convert(expected.subarray(to, to + count * output), 0);
            transformGuestRecords(bufferPort(bytes), from, to, count, input, output, (dst, i)=>{
                assert.ok(dst.length <= 0x10000);
                convert(dst, i);
            });
            assert.deepEqual(bytes, expected, [input, output, shift].join('/'));
        }
    }
});

test('an edit preserves neighbouring bytes across legacy windows and observed ports', ()=>{
    for (const open of [bufferPort, windowsOnly])
    {
        const bytes = new Uint8Array(0x11008).fill(17);
        /** @type {string[]} */
        const events = [];
        const port = createPort(observed(open(bytes), {
            read: ()=>void events.push('read'),
            writing: ()=>void events.push('writing'),
            wrote: ()=>void events.push('wrote'),
        }));
        port.writeInto(3, 0x11002, (part, offset)=>{
            for (let i = 3 - (offset & 3); i < part.length; i += 4)
            {
                part[i] = 91;
            }
        }, true);
        assert.deepEqual(events, ['read', 'writing', 'wrote']);
        assert.ok(bytes.every((v, i)=>v === (i >= 3 && i < 0x11005 && i % 4 === 2 ? 91 : 17)));
    }
});

test('an observer is told of words read where they lie, and a memory that has none says so', ()=>{
    const words = Int32Array.of(5, 6, 7, 8);
    /** @type {any} */
    const source = Object.assign(windowsOnly(new Uint8Array(words.buffer)), {
        placedWords: (/** @type {number} */ address, /** @type {number} */ count,
            /** @type {any} */ into)=>
        {
            into.words = words;
            into.at = address / 4;
            return into.at + count <= words.length;
        } });
    /** @type {number[][]} */
    const reads = [];
    const port = createPort(observed(source, { read: (address, length)=>reads.push([address,
        length]) }));
    const place = { words: new Int32Array(0), at: 0 };
    assert.equal(port.placedWords(4, 3, place), true);
    assert.deepEqual([place.words, place.at], [words, 1]);
    assert.deepEqual(reads, [[4, 12]]);
    assert.equal(port.placedWords(8, 3, place), false);
    assert.equal(windowsOnly(new Uint8Array(16)).placedWords(0, 1, place), false);
});

test('a run of dwords is stored in one write up to 256 bytes and a page, whatever its values', ()=>{
    const ram = new Uint8Array(8192);
    /** @type {number[][]} */
    const writes = [];
    const port = createPort(observed(bufferPort(ram), { wrote: (address, length)=>{
        writes.push([address, length]);
    } }));
    const values = [0, 1, -1, 0x80000000, 0xffffffff, 0x7fffffff, -0x80000000, 2 ** 32 + 5];
    assert.equal(port.set32s(64, values), 64 + 32);
    assert.deepEqual(writes, [[64, 32]]);
    assert.deepEqual(port.i32s(64, 8, []), values.map(value=>value | 0));
    const long = Int32Array.from({ length: 150 }, (_, at)=>Math.imul(at + 1, 0x9e3779b1));
    assert.equal(port.set32s(1001, long), 1001 + 600);
    assert.deepEqual(writes.slice(1), [[1001, 256], [1257, 256], [1513, 88]]);
    assert.deepEqual(port.i32s(1001, 150, new Int32Array(150)), long);
    assert.equal(port.set32s(8, []), 8);
    assert.equal(writes.length, 4, 'nothing is written for none');
    port.set32s(4086, long.subarray(0, 6));
    assert.deepEqual(writes.slice(4), [[4086, 8], [4094, 4], [4098, 12]], 'cut where a page ends');
});

test('a range checked through an observed port is told as read once, and nothing copied', ()=>{
    /** @type {any[]} */
    const told = [];
    const port = { ...windowsOnly(new Uint8Array(64)),
        assertRange: (/** @type {number} */ address, /** @type {number} */ length,
            /** @type {string} */ mode)=>void told.push(['checked', address, length, mode]) };
    const seen = createPort(observed(port, {
        read: (address, length)=>told.push(['read', address, length]) }));
    verifyGuestRange(seen, 8, 16);
    verifyGuestRange(seen, 8, 16, 'write');
    assert.deepEqual(told, [['read', 8, 16], ['checked', 8, 16, 'read'],
        ['checked', 8, 16, 'write']]);
});
