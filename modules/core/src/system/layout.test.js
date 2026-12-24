/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    GUID, POINT, RECT, fieldOf, fieldsOf, highOf, layoutOf, read, struct, union, widthOf,
    write,
} from './layout.js';
import { bufferPort } from './port.js';

test('a field sits on its natural alignment and the end is padded to the most aligned', ()=>{
    // { char; short; char; int; char } is 1+1pad+2+1+3pad+4+1+3pad = 16 by
    // the compiler's rule at either width.
    const mixed = struct([['a', 'u8'], ['b', 'u16'], ['c', 'u8'], ['d', 'u32'], ['e', 'u8']]);
    assert.deepEqual({ ...mixed.at(4) }, { a: 0, b: 2, c: 4, d: 8, e: 12, SIZE: 16 });
    assert.deepEqual({ ...mixed.at(8) }, { ...mixed.at(4) });
    // A pointer is the width's own size and alignment; a 64-bit integer is
    // aligned to 8 at either width, as MSVC aligns a double or an __int64.
    const pointed = struct([['n', 'u32'], ['p', 'ptr'], ['q', 'u64']]);
    assert.deepEqual({ ...pointed.at(4) }, { n: 0, p: 4, q: 8, SIZE: 16 });
    assert.deepEqual({ ...pointed.at(8) }, { n: 0, p: 8, q: 16, SIZE: 24 });
    assert.equal(pointed.alignOf(4), 8);
});

test('pack caps every alignment, as #pragma pack does', ()=>{
    const packed = struct([['a', 'u8'], ['b', 'u32'], ['p', 'ptr']], { pack: 1 });
    assert.deepEqual({ ...packed.at(8) }, { a: 0, b: 1, p: 5, SIZE: 13 });
    const two = struct([['a', 'u8'], ['b', 'u32']], { pack: 2 });
    assert.deepEqual({ ...two.at(4) }, { a: 0, b: 2, SIZE: 6 });
});

test('an embedded structure, an array and a union take their room; a nameless one flattens', ()=>{
    const outer = struct([['tag', 'u16'], ['where', POINT], ['bounds', RECT, 2],
        [null, union([['whole', 'u64'], [['low', 'u32'], ['high', 'u32']]])], [null, 'u8', 3],
        ['last', 'u8']]);
    assert.deepEqual({ ...outer.at(4) }, { tag: 0, where: 4, bounds: 12, whole: 48, low: 48,
        high: 52, last: 59, SIZE: 64 });
    assert.equal(fieldOf(outer.at(4), 'bounds')?.count, 2);
    assert.equal(fieldOf(outer.at(4), 'bounds')?.size, 16);
    assert.deepEqual(fieldsOf(outer.at(4)).map(f=>f.name),
        ['tag', 'where', 'bounds', 'whole', 'low', 'high', 'last']);
    assert.equal(widthOf(outer.at(8)), 8);
    assert.equal(layoutOf(outer.at(4)), outer, 'a table leads back to its layout');
});

test('a name given twice, or SIZE, is refused when the layout is laid out', ()=>{
    assert.throws(()=>struct([['a', 'u32'], ['a', 'u32']]).at(4), /twice/);
    assert.throws(()=>struct([['SIZE', 'u32']]).at(4), /twice/);
    assert.throws(()=>struct([['a', 'u32'], [null, struct([['a', 'u8']])]]).at(4), /twice/);
});

test('offsetOf answers a named field and refuses any other', ()=>{
    assert.equal(RECT.offsetOf('bottom', 8), 12);
    assert.throws(()=>RECT.offsetOf('width'), RangeError);
    assert.throws(()=>RECT.offsetOf('SIZE'), RangeError);
    assert.throws(()=>fieldsOf(/** @type {any} */ ({ SIZE: 4 })), TypeError);
});

test('every scalar kind is read back as it was written, in place', ()=>{
    const all = struct([['u8', 'u8'], ['i8', 'i8'], ['u16', 'u16'], ['i16', 'i16'],
        ['u32', 'u32'], ['i32', 'i32'], ['f32', 'f32'], ['f64', 'f64'], ['u64', 'u64'],
        ['i64', 'i64'], ['ptr', 'ptr'], ['handle', 'handle']]);
    for (const width of [4, 8])
    {
        const table = all.at(width);
        const bytes = new Uint8Array(0x10 + table.SIZE);
        const view = bufferPort(bytes);
        const values = { u8: 0xfe, i8: -2, u16: 0xfffe, i16: -2, u32: 0xfffffffe, i32: -2,
            f32: 1.5, f64: Math.PI, u64: 0xfedcba9876543210n, i64: -2n,
            ptr: width === 8 ? 0x1234_5678_9abc : 0x89abcdef, handle: 0x88 };
        for (const [name, value] of Object.entries(values))
        {
            write(view, 0x10, table, name, value);
        }
        for (const [name, value] of Object.entries(values))
        {
            assert.equal(read(view, 0x10, table, name), value, `${name} at ${width}`);
        }
        assert.deepEqual([...bytes.subarray(0, 0x10)], new Array(0x10).fill(0),
            'nothing is written before the structure');
    }
});

test('a 64-bit handle is sign-extended, an address zero-extended and kept whole', ()=>{
    const pair = struct([['h', 'handle'], ['p', 'ptr']]);
    const table = pair.at(8);
    const bytes = new Uint8Array(16);
    const view = bufferPort(bytes);
    const words = new DataView(bytes.buffer);
    write(view, 0, table, 'h', -1);
    write(view, 0, table, 'p', -1);
    assert.equal(words.getBigInt64(0, true), -1n, 'HWND_TOPMOST is -1 whole');
    assert.equal(words.getBigUint64(8, true), 0xffffffffn,
        'a dword some bitwise operator made signed names the same address');
    write(view, 0, table, 'h', 2 ** 33 + 5);
    assert.equal(words.getBigUint64(0, true), 2n ** 33n + 5n, 'past 4 GiB it is held whole');
    assert.equal(highOf(0x80000000, 'handle'), 0xffffffff);
    assert.equal(highOf(0x80000000, 'ptr'), 0);
    // At 32 bits each is one dword, and nothing after it is touched.
    const narrow = pair.at(4);
    bytes.fill(0xaa);
    write(view, 0, narrow, 'h', -1);
    assert.equal(words.getUint32(0, true), 0xffffffff);
    assert.equal(words.getUint32(8, true), 0xaaaaaaaa);
});

test('a handle dword widens by sign as a bigint too, but a wide value keeps both words', ()=>{
    const table = struct([['h', 'handle'], ['p', 'ptr']]).at(8);
    const port = bufferPort(new Uint8Array(table.SIZE), 8);
    for (const value of [0x7fffffffn, 0x80000000n, 0xffffffffn])
    {
        write(port, 0, table, 'h', value);
        write(port, 0, table, 'p', value);
        assert.equal(port.i64(table.h), BigInt.asIntN(32, value));
        assert.equal(port.u64(table.p), value);
    }
    const wide = 0xfedcba98ffffffffn;
    write(port, 0, table, 'h', wide);
    assert.equal(port.u64(table.h), wide);
});

test('a LONG_PTR the program owns goes back whole and signed at either width', ()=>{
    const item = struct([['mask', 'u32'], ['lParam', 'iptr']]);
    for (const [width, values] of /** @type {[4 | 8, number[]][]} */ ([
        [4, [0, 7, -1, -0x80000000]], [8, [0, 7, -1, 0x1_4000_0010, -0x1_4000_0010]]]))
    {
        const table = item.at(width);
        const port = bufferPort(new Uint8Array(table.SIZE), width);
        for (const value of values)
        {
            write(port, 0, table, 'lParam', value);
            assert.equal(read(port, 0, table, 'lParam'), value);
            assert.equal(port.iptr(table.lParam), value, 'as the port reads one');
        }
        // An address above 2 GiB in a 32-bit process, kept as its dword.
        write(port, 0, table, 'lParam', 0x90000000);
        assert.equal(port.u32(table.lParam), 0x90000000);
    }
});

test('a field that is no scalar is not read or written as one', ()=>{
    const table = struct([['where', POINT], ['name', 'u16', 4]]).at(4);
    const view = bufferPort(new Uint8Array(16));
    assert.throws(()=>read(view, 0, table, 'where'), RangeError);
    assert.throws(()=>write(view, 0, table, 'name', 1), RangeError);
    assert.throws(()=>read(view, 0, table, 'missing'), RangeError);
});

test('windef.h: POINT is 8 and RECT 16 at both widths; guiddef.h: GUID 16, on four', ()=>{
    for (const width of [4, 8])
    {
        assert.deepEqual({ ...POINT.at(width) }, { x: 0, y: 4, SIZE: 8 });
        assert.deepEqual({ ...RECT.at(width) },
            { left: 0, top: 4, right: 8, bottom: 12, SIZE: 16 });
        assert.deepEqual({ ...GUID.at(width) },
            { Data1: 0, Data2: 4, Data3: 6, Data4: 8, SIZE: 16 });
        assert.equal(GUID.alignOf(width), 4);
    }
});

test('a LONG_PTR of the program\'s own comes back every bit of it', ()=>{
    // A double, a hash or two packed words: past 2^53 a number would drop the low bits.
    const table = struct([['own', 'iptr']]).at(8);
    const port = bufferPort(new Uint8Array(8), 8);
    for (const value of [0x1234_5678_9abc_def1n, -0x1234_5678_9abc_def1n, 0x7fff_ffff_ffff_ffffn])
    {
        port.set64(0, value);
        const held = read(port, 0, table, 'own');
        port.set64(0, 0n);
        write(port, 0, table, 'own', held);
        assert.equal(port.i64(0), value);
    }
    for (const value of [-1, 0, 5, 0x7ff6_0000_1000, -(2 ** 40)])
    {
        write(port, 0, table, 'own', value);
        assert.equal(read(port, 0, table, 'own'), value, 'a number, wherever a number holds it');
    }
});

test('a tchar is a byte in the A form and a word in the W form, embedded and in an array', ()=>{
    // wingdi.h's shape: a name between dwords, the W form's later fields moved by it.
    const name = struct([['face', 'tchar', 5]]);
    const device = struct([['cb', 'u32'], ['name', 'tchar', 3], ['next', 'ptr'], ['font', name],
        ['pad', 'tchar']]);
    assert.deepEqual({ ...device.at(4, 1) },
        { cb: 0, name: 4, next: 8, font: 12, pad: 17, SIZE: 20 });
    assert.deepEqual({ ...device.at(4, 2) },
        { cb: 0, name: 4, next: 12, font: 16, pad: 26, SIZE: 28 });
    assert.deepEqual({ ...device.at(8, 2) },
        { cb: 0, name: 4, next: 16, font: 24, pad: 34, SIZE: 40 });
    assert.equal(device.at(8), device.at(8, 1), 'the A form where no unit is named');
    assert.equal(POINT.at(4, 2), POINT.at(4, 1), 'one table where there is no text in it');
    const port = bufferPort(new Uint8Array(40));
    write(port, 0, device.at(4, 1), 'pad', 0x141);
    write(port, 0, device.at(4, 2), 'pad', 0x141);
    assert.equal(read(port, 0, device.at(4, 1), 'pad'), 0x41);
    assert.equal(read(port, 0, device.at(4, 2), 'pad'), 0x141);
});
