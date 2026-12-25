/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The buffer has no width: a value a 32-bit format describes flat and a
 * 64-bit one member by member is the same bytes, read back in a process of
 * either width, and everything a read made is freed once. The types only a
 * member walk has - a union, a trailing array, an interface among other
 * members - are held to buffers written out from NDR's rules.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ROBUST_CORRELATION_BYTES, createNdr } from './ndr.js';
import { FC, POINTER } from './ndr-format.js';
import { RPC_STATUS, RpcException } from './rpc-status.js';
import * as layouts from './layouts.js';
import { read, write } from '../../../system/layout.js';
import { guestOver, testAtWidths } from '../common/guest.fixture.js';

const MESSAGE = 0x100;
const FORMAT = 0x800;
const BUFFER = 0x1000;
const DATA = 0x4000;
const HEAP = 0x10000;

/** @param {number} value */
const le16 = value=>[value & 0xff, (value >> 8) & 0xff];
/** @param {number} value */
const le32 = value=>[...le16(value), ...le16(value >>> 16)];
/** @param {number} value */
const double = value=>[...new Uint8Array(Float64Array.of(value).buffer)];
/** @param {string} text */
const wide = text=>[...text, '\0'].flatMap(c=>le16(c.charCodeAt(0)));
/** The referent ID the engine gives the nth pointer. @param {number} n */
const id = n=>le32(0x20000 + n * 4);

/**
 * One process of a width: its memory, a heap that knows what is live, and the
 * engine's passes over a stub message.
 *
 * @param {4 | 8} width @param {{ correlation?: number }} [options]
 */
function side(width, { correlation = undefined } = {}){
    const memory = new Uint8Array(0x20000);
    const guest = guestOver(memory, width);
    const table = layouts.STUB_MESSAGE.at(width);
    let top = HEAP;
    /** @type {Set<number>} */
    const live = new Set();
    /** @type {number[]} */
    const released = [];
    const ndr = createNdr({
        guest,
        allocate: (_call, bytes)=>{
            const at = (top + 7) & ~7;
            top = at + bytes;
            live.add(at);
            memory.fill(0xcc, at, top);
            return at;
        },
        free: (_call, address)=>{
            assert.ok(live.delete(address), `0x${address.toString(16)} freed, which is not live`);
        },
        marshalInterface: async(_call, pointer)=>Uint8Array.of(0x4d, 0x45, 0x4f, 0x57,
            ...le32(pointer)),
        unmarshalInterface: async(_call, objref)=>0x7000 + objref[4],
        releaseInterface: (_call, pointer)=>{
            released.push(pointer);
        },
        interfaceBytes: 8,
    });
    const call = { message: MESSAGE };
    /** @param {Record<string, number>} fields */
    const set = fields=>{
        for (const [name, value] of Object.entries(fields))
        {
            write(guest, MESSAGE, table, name, value);
        }
    };
    return { memory, guest, ndr, call, live, released, set,
        /** @param {number} at @param {number[]} bytes */
        place(at, bytes){
            memory.set(bytes, at);
            return at;
        },
        /** A pointer in this process's width. @param {number} at @param {number} value */
        point(at, value){
            guest.setPtr(at, value);
        },
        /** @param {number} value @param {number} format */
        async write(value, format){
            ndr.begin(MESSAGE, correlation);
            set({ IS_CLIENT: 1, BUFFER_LENGTH: 0 });
            await ndr.bufferSize(call, value, format);
            const length = Number(read(guest, MESSAGE, table, 'BUFFER_LENGTH'));
            set({ BUFFER, BUFFER_START: BUFFER, BUFFER_END: BUFFER + length });
            await ndr.marshall(call, value, format);
            const used = Number(read(guest, MESSAGE, table, 'BUFFER')) - BUFFER;
            assert.equal(used, length, 'the sizing pass counted what was written');
            return [...memory.subarray(BUFFER, BUFFER + used)];
        },
        /**
         * Reads a value into memory made for it, on the server's side.
         *
         * @param {number[]} bytes @param {number} format
         * @returns {Promise<number>} where it is
         */
        async read(bytes, format){
            ndr.begin(MESSAGE, correlation);
            memory.set(bytes, BUFFER);
            set({ IS_CLIENT: 0, BUFFER, BUFFER_START: BUFFER, BUFFER_END: BUFFER + bytes.length });
            guest.setPtr(DATA + 0x800, 0);
            await ndr.unmarshall(call, DATA + 0x800, format, false);
            assert.equal(Number(read(guest, MESSAGE, table, 'BUFFER')) - BUFFER, bytes.length,
                'every byte was read');
            return guest.ptr(DATA + 0x800);
        },
        /** Frees what a value holds and the value. @param {number} at @param {number} format */
        async drop(at, format){
            await ndr.free(call, at, format);
            await ndr.releaseMade(call, at);
            assert.deepEqual([...live], [], 'everything the read made is freed, once');
        },
    };
}

/** struct { long id; [unique, string] wchar_t *name; double weight; } as MIDL has it at 32 bits
 * and at 64. @param {4 | 8} width */
const partFormat = width=>(width === 4
    ? [FC.PSTRUCT, 7, ...le16(16), FC.PP, FC.PAD, FC.NO_REPEAT, FC.PAD, ...le16(4), ...le16(4),
        FC.UP, POINTER.SIMPLE_POINTER, FC.C_WSTRING, FC.PAD, FC.END,
        FC.LONG, FC.LONG, FC.DOUBLE, FC.PAD, FC.END]
    : [FC.BOGUS_STRUCT, 7, ...le16(24), ...le16(0), ...le16(8),
        FC.LONG, FC.ALIGNM8, FC.POINTER, FC.DOUBLE, FC.PAD, FC.END,
        FC.UP, POINTER.SIMPLE_POINTER, FC.C_WSTRING, FC.PAD]);

testAtWidths('a structure with a pointer is the same buffer from either width, and is read back',
    async width=>{
        const from = side(width);
        const format = from.place(FORMAT, partFormat(width));
        from.place(DATA + 0x100, wide('nut'));
        from.place(DATA, le32(7));
        from.point(DATA + width, DATA + 0x100);
        from.place(DATA + 2 * width, double(1.25));
        const bytes = [...le32(7), ...id(0), ...double(1.25),
            ...le32(4), ...le32(0), ...le32(4), ...wide('nut')];
        assert.deepEqual(await from.write(DATA, format), bytes);

        for (const other of /** @type {const} */ ([4, 8]))
        {
            const to = side(other);
            const made = await to.read(bytes, to.place(FORMAT, partFormat(other)));
            assert.equal(to.guest.u32(made), 7);
            assert.equal(to.guest.wstr(to.guest.ptr(made + other)), 'nut');
            assert.equal(to.guest.f64(made + 2 * other), 1.25);
            await to.drop(made, FORMAT);
        }
    });

testAtWidths('an array of structures counted by a field of what holds its pointer: every ID in'
    + ' its place, then each pointee, each element\'s own pointer after the whole array',
async width=>{
    // struct { long count; [size_is(count)] PART *parts; }, all of it walked by members.
    const PART = [FC.BOGUS_STRUCT, 3, ...le16(2 * width), ...le16(0), ...le16(width === 8 ? 7 : 5),
        FC.LONG, ...width === 8 ? [FC.ALIGNM8] : [], FC.POINTER, ...width === 8 ? [FC.PAD] : [],
        FC.END, FC.UP, POINTER.SIMPLE_POINTER, FC.LONG, FC.PAD];
    const partAt = FORMAT + 0x100;
    const arrayAt = FORMAT + 0x80;
    /** @param {number} at @param {number} to */
    const toward = (at, to)=>le16(to - at);
    const array = [FC.BOGUS_ARRAY, 3, ...le16(0), 0x10 | FC.LONG, 0, ...le16(0),
        ...le32(0xffffffff), FC.EMBEDDED_COMPLEX, 0, ...toward(arrayAt + 14, partAt), FC.PAD,
        FC.END];
    const pointerAt = FORMAT + 0x10;
    const holder = [FC.BOGUS_STRUCT, 3, ...le16(2 * width), ...le16(0),
        ...toward(FORMAT + 6, pointerAt), FC.LONG, ...width === 8 ? [FC.ALIGNM8] : [], FC.POINTER,
        FC.END];
    const s = side(width);
    s.place(partAt, PART);
    s.place(arrayAt, array);
    s.place(pointerAt, [FC.UP, 0, ...toward(pointerAt + 2, arrayAt)]);
    const format = s.place(FORMAT, holder);
    s.place(DATA, le32(2));
    s.point(DATA + width, DATA + 0x100);
    s.place(DATA + 0x100, le32(11));
    s.point(DATA + 0x100 + width, DATA + 0x200);
    s.place(DATA + 0x100 + 2 * width, le32(12));
    s.point(DATA + 0x100 + 3 * width, 0);
    s.place(DATA + 0x200, le32(99));
    const bytes = [...le32(2), ...id(0), ...le32(2), ...le32(11), ...id(1), ...le32(12),
        ...le32(0), ...le32(99)];
    assert.deepEqual(await s.write(DATA, format), bytes);

    const to = side(width);
    to.place(partAt, PART);
    to.place(arrayAt, array);
    to.place(pointerAt, [FC.UP, 0, ...toward(pointerAt + 2, arrayAt)]);
    to.place(FORMAT, holder);
    const made = await to.read(bytes, FORMAT);
    const parts = to.guest.ptr(made + width);
    assert.equal(to.guest.u32(parts), 11);
    assert.equal(to.guest.u32(to.guest.ptr(parts + width)), 99);
    assert.equal(to.guest.u32(parts + 2 * width), 12);
    assert.equal(to.guest.ptr(parts + 3 * width), 0);
    await to.drop(made, FORMAT);
});

testAtWidths('a structure that ends in an array has the count before it', async width=>{
    // struct { long count; short tail[]; }: the count a field, read back from the array's start.
    const arrayAt = FORMAT + 0x20;
    const s = side(width);
    s.place(arrayAt, [FC.CARRAY, 1, ...le16(2), FC.LONG, 0, ...le16(-4 & 0xffff), FC.SHORT,
        FC.END]);
    const format = s.place(FORMAT, [FC.CSTRUCT, 3, ...le16(4), ...le16(arrayAt - FORMAT - 4),
        FC.LONG, FC.END]);
    s.place(DATA, [...le32(3), ...le16(5), ...le16(6), ...le16(7)]);
    const bytes = [...le32(3), ...le32(3), ...le16(5), ...le16(6), ...le16(7)];
    assert.deepEqual(await s.write(DATA, format), bytes);
    const made = await s.read(bytes, format);
    assert.deepEqual([...s.memory.subarray(made, made + 10)], bytes.slice(4));
    await s.drop(made, format);
});

testAtWidths('a union sends its discriminant and the arm it names; a tag with no arm is refused',
    async width=>{
        // [switch_is(kind)] union { case 1: long; case 2: [unique] long *; } after `kind`.
        const armsAt = FORMAT + 0x20;
        const pointerAt = FORMAT + 0x40;
        const s = side(width);
        s.place(armsAt, [...le16(width), ...le16(2), ...le32(1), ...le16(0x8000 | FC.LONG),
            ...le32(2), ...le16(pointerAt - (armsAt + 14)), ...le16(0xffff)]);
        s.place(pointerAt, [FC.UP, POINTER.SIMPLE_POINTER, FC.LONG, FC.PAD]);
        const format = s.place(FORMAT, [FC.NON_ENCAPSULATED_UNION, FC.LONG, FC.LONG, 0,
            ...le16(-8 & 0xffff), ...le16(armsAt - FORMAT - 6)]);
        s.place(DATA, le32(1));
        s.place(DATA + 8, le32(0x1234));
        assert.deepEqual(await s.write(DATA + 8, format), [...le32(1), ...le32(0x1234)]);

        s.place(DATA, le32(2));
        s.point(DATA + 8, DATA + 0x40);
        s.place(DATA + 0x40, le32(77));
        const bytes = [...le32(2), ...id(0), ...le32(77)];
        assert.deepEqual(await s.write(DATA + 8, format), bytes);
        const made = await s.read(bytes, format);
        assert.equal(s.guest.u32(s.guest.ptr(made)), 77);

        s.place(DATA, le32(3));
        await assert.rejects(s.write(DATA + 8, format), (/** @type {unknown} */ e)=>
            e instanceof RpcException && e.code === RPC_STATUS.S_INVALID_TAG);
    });

testAtWidths('an interface among a structure\'s members is its ID there and its OBJREF after',
    async width=>{
        const ipAt = FORMAT + 0x40;
        const s = side(width);
        s.place(ipAt, [FC.IP, FC.CONSTANT_IID, ...new Array(16).fill(1)]);
        const format = s.place(FORMAT, [FC.BOGUS_STRUCT, 3, ...le16(3 * width), ...le16(0),
            ...le16(0), FC.EMBEDDED_COMPLEX, 0, ...le16(ipAt - FORMAT - 10), FC.LONG,
            ...width === 8 ? [FC.ALIGNM8] : [], FC.EMBEDDED_COMPLEX, 0,
            ...le16(ipAt - FORMAT - (width === 8 ? 16 : 15)), FC.END]);
        s.point(DATA, 0x42);
        s.place(DATA + width, le32(5));
        s.point(DATA + 2 * width, 0);
        const bytes = [...id(0), ...le32(5), ...le32(0), ...le32(8), ...le32(8),
            0x4d, 0x45, 0x4f, 0x57, ...le32(0x42)];
        assert.deepEqual(await s.write(DATA, format), bytes);
        const made = await s.read(bytes, format);
        assert.equal(s.guest.ptr(made), 0x7042);
        assert.equal(s.guest.ptr(made + 2 * width), 0);
        await s.drop(made, format);
        assert.deepEqual(s.released, [0x7042]);
    });

testAtWidths('an integer the size of a pointer is four bytes in the buffer, its sign kept',
    async width=>{
        const s = side(width);
        const format = s.place(FORMAT, [FC.INT3264, FC.PAD, FC.UINT3264, FC.PAD]);
        s.place(DATA, new Array(8).fill(0xfe));
        assert.deepEqual(await s.write(DATA, format), [0xfe, 0xfe, 0xfe, 0xfe]);
        const minus = await s.read(le32(0xfffffffe), format);
        assert.equal(s.guest.i32(minus), -2);
        const plain = await s.read(le32(0xfffffffe), FORMAT + 2);
        assert.equal(s.guest.ptr(plain), 0xfffffffe);
        if (width === 8)
        {
            assert.equal(s.guest.i64(minus), -2n);
        }
    });

test('a value out of its [range] is refused as it is read', async()=>{
    const s = side(8);
    const format = s.place(FORMAT, [FC.RANGE, FC.LONG, ...le32(-1), ...le32(10)]);
    assert.equal(s.guest.i32(await s.read(le32(-1), format)), -1);
    await assert.rejects(s.read(le32(11), format), (/** @type {unknown} */ e)=>
        e instanceof RpcException && e.code === RPC_STATUS.X_INVALID_BOUND);
});

test('a /robust procedure\'s correlation descriptors are six bytes', async()=>{
    const s = side(8, { correlation: ROBUST_CORRELATION_BYTES });
    // An array of two pointers, its count a constant: the elements' description after six bytes
    // of conformance and six of variance.
    const format = s.place(FORMAT, [FC.BOGUS_ARRAY, 3, ...le16(0), 0x40, 0, ...le16(2),
        ...le16(1), ...le32(0xffffffff), ...le16(0), FC.UP, POINTER.SIMPLE_POINTER, FC.LONG,
        FC.PAD, FC.END]);
    s.point(DATA, DATA + 0x40);
    s.point(DATA + 8, 0);
    s.place(DATA + 0x40, le32(3));
    assert.deepEqual(await s.write(DATA, format), [...le32(2), ...id(0), ...le32(0), ...le32(3)]);
});
