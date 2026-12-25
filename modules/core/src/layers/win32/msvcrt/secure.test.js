/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSecureFunctions, STRUNCATE } from './secure.js';
import { fakeMemory } from './harness.test.js';
import { guestWindow } from './guest-window.fixture.js';
import { MADE_BYTES, writeMade } from '../../../system/port.js';

const EINVAL = 22;
const ERANGE = 34;

const build = ()=>{
    const memory = fakeMemory();
    const errno = /** @type {number[]} */ ([]);
    const table = /** @type {Record<string, any>} */ (createSecureFunctions({
        ...memory, errno: code=>errno.push(code),
    }));
    /** A buffer of `size` bytes filled with 'X'. @param {number} size */
    const filled = size=>{
        const at = memory.allocate(size);
        memory.fillMemory(at, 0x58, size);
        return at;
    };
    /** @param {number} at @param {number} count */
    const bytes = (at, count)=>String.fromCharCode(...memory.bytes.subarray(at, at + count));
    return { memory, table, errno, filled, bytes };
};

test('strcpy_s copies what fits and clears the first character of what does not', ()=>{
    const { memory, table, errno, filled, bytes } = build();
    const dest = filled(8);
    assert.equal(table.strcpy_s.handler([dest, 8, memory.put('small')]), 0);
    assert.equal(memory.text(dest), 'small');
    assert.equal(table.strcpy_s.handler([dest, 8, memory.put('atoolongstring')]), ERANGE);
    assert.equal(bytes(dest, 8), '\0toolong', 'the characters that fitted stay behind');
    assert.equal(table.strcpy_s.handler([dest, 8, 0]), EINVAL);
    assert.equal(bytes(dest, 1), '\0');
    assert.equal(table.strcpy_s.handler([0, 8, memory.put('x')]), EINVAL);
    assert.deepEqual(errno, [ERANGE, EINVAL, EINVAL]);
});

test('a copy ahead of its own source reads back what it wrote', ()=>{
    const { memory, table, bytes } = build();
    const dest = memory.allocate(8);
    memory.writeMemory(dest, Uint8Array.of(0x31, 0));
    assert.equal(table.strncpy_s.handler([dest + 1, 4, dest, 0xffffffff]), STRUNCATE);
    assert.equal(bytes(dest, 5), '1111\0');
    memory.writeMemory(dest, Uint8Array.of(0x31, 0, 0, 0, 0, 0));
    assert.equal(table.strcpy_s.handler([dest + 1, 4, dest]), ERANGE);
    assert.equal(bytes(dest, 5), '1\x00111');
});

test('strncpy_s copies at most count, and _TRUNCATE what fits', ()=>{
    const { memory, table, filled } = build();
    const dest = filled(8);
    const source = memory.put('abcdefghij');
    assert.equal(table.strncpy_s.handler([dest, 8, source, 3]), 0);
    assert.equal(memory.text(dest), 'abc');
    assert.equal(table.strncpy_s.handler([dest, 8, source, 0xffffffff]), STRUNCATE);
    assert.equal(memory.text(dest), 'abcdefg');
    assert.equal(table.strncpy_s.handler([dest, 8, source, 8]), ERANGE);
    assert.equal(memory.text(dest), '');
    memory.writeMemory(dest, Uint8Array.of(0x61));
    assert.equal(table.strncpy_s.handler([dest, 8, 0, 0]), 0, 'nothing to copy from nothing');
    assert.equal(memory.text(dest), '');
    assert.equal(table.strncpy_s.handler([dest, 8, 0, 1]), EINVAL);
    assert.equal(table.strncpy_s.handler([0, 0, 0, 0]), 0);
});

test('strcat_s and strncat_s need a terminator within the size', ()=>{
    const { memory, table, filled, bytes } = build();
    const dest = filled(8);
    assert.equal(table.strcat_s.handler([dest, 8, memory.put('x')]), EINVAL);
    assert.equal(bytes(dest, 2), '\0X', 'cleared, the rest as it was');
    assert.equal(table.strcat_s.handler([dest, 8, memory.put('abc')]), 0);
    assert.equal(table.strcat_s.handler([dest, 8, memory.put('def')]), 0);
    assert.equal(memory.text(dest), 'abcdef');
    assert.equal(table.strcat_s.handler([dest, 8, memory.put('gh')]), ERANGE);
    assert.equal(bytes(dest, 8), '\0bcdefgh');
    memory.writeMemory(dest, Uint8Array.of(0x61, 0));
    assert.equal(table.strncat_s.handler([dest, 4, memory.put('bcdef'), 0xffffffff]),
        STRUNCATE);
    assert.equal(memory.text(dest), 'abc');
    assert.equal(table.strncat_s.handler([dest, 8, memory.put('xyz'), 2]), 0);
    assert.equal(memory.text(dest), 'abcxy');
    assert.equal(table.strncat_s.handler([dest, 8, 0, 0]), 0);
    assert.equal(table.strncat_s.handler([dest, 8, 0, 1]), EINVAL);
    assert.equal(table.strncat_s.handler([0, 4, memory.put(''), 0]), EINVAL);
});

test('a forward overlap repeats its prefix even at an odd distance between wide strings', ()=>{
    const { memory, table, filled, bytes } = build();
    const at = filled(32);
    memory.bytes.set([65, 66, 0], at);
    assert.equal(table.strcpy_s.handler([at + 2, 7, at]), ERANGE);
    assert.equal(bytes(at, 10), 'AB\0BABABAX');
    memory.bytes.set([0, 65, 0, 66, 66, 66, 66, 66], at);
    assert.equal(table.wcscpy_s.handler([at + 3, 5, at]), 0);
    assert.deepEqual([...memory.bytes.subarray(at + 3, at + 8)], [0, 65, 0, 0, 66]);
});

test('wcscpy_s and wcsncat_s count wide characters', ()=>{
    const { memory, table } = build();
    const dest = memory.allocate(16);
    assert.equal(table.wcscpy_s.handler([dest, 8, memory.putWide('wide')]), 0);
    assert.equal(memory.wide(dest), 'wide');
    assert.equal(table.wcsncat_s.handler([dest, 8, memory.putWide('open'), 0xffffffff]),
        STRUNCATE);
    assert.equal(memory.wide(dest), 'wideope');
    assert.equal(table.wcsnlen.handler([dest, 3]), 3);
    assert.equal(table.strnlen.handler([memory.put('four'), 16]), 4);
});

test('memcpy_s zeroes a destination it refuses, and memmove_s leaves it', ()=>{
    const { memory, table, errno, filled, bytes } = build();
    const dest = filled(8);
    const big = memory.put('0123456789');
    assert.equal(table.memcpy_s.handler([dest, 8, big, 6]), 0);
    assert.equal(bytes(dest, 8), '012345XX');
    assert.equal(table.memcpy_s.handler([dest, 8, big, 10]), ERANGE);
    assert.equal(bytes(dest, 8), '\0'.repeat(8));
    memory.fillMemory(dest, 0x58, 8);
    assert.equal(table.memcpy_s.handler([dest, 8, 0, 4]), EINVAL);
    assert.equal(bytes(dest, 8), '\0'.repeat(8));
    memory.fillMemory(dest, 0x58, 8);
    assert.equal(table.memcpy_s.handler([dest, 0, big, 4]), ERANGE);
    assert.equal(table.memcpy_s.handler([0, 0, 0, 0]), 0, 'nothing to copy');
    assert.equal(table.memmove_s.handler([dest, 8, big, 10]), ERANGE);
    assert.equal(table.memmove_s.handler([dest, 8, 0, 4]), EINVAL);
    assert.equal(bytes(dest, 8), 'XXXXXXXX');
    assert.deepEqual(errno, [ERANGE, EINVAL, ERANGE, ERANGE, EINVAL]);
});

test('the case functions measure before they fold, and clear on any refusal', ()=>{
    const { memory, table, bytes } = build();
    const text = memory.put('GoRrIsTeR');
    assert.equal(table._strlwr_s.handler([text, 5]), EINVAL);
    assert.equal(bytes(text, 9), '\0oRrIsTeR');
    const wide = memory.putWide('x');
    assert.equal(table._wcsupr_s.handler([wide, 0]), EINVAL);
    assert.equal(memory.wide(wide), '', 'a size of zero clears it too');
    const good = memory.putWide('mixed Case 1');
    assert.equal(table._wcsupr_s.handler([good, 32]), 0);
    assert.equal(memory.wide(good), 'MIXED CASE 1');
    assert.equal(table._strupr_s.handler([0, 4]), EINVAL);
});

test('a wide fold preserves non-ASCII units and a long set overwrites both bytes', ()=>{
    const { memory, table, filled } = build();
    const length = MADE_BYTES / 2 + 1;
    const at = filled(length * 2 + 4) + 1;
    memory.guest.set16(at, 0x0161);
    memory.guest.set16(at + 2, 0x61);
    memory.guest.set16(at + (length - 1) * 2, 0x7a);
    memory.guest.set16(at + length * 2, 0);
    const { writeInto } = memory.guest;
    /** @type {number[]} */
    const writes = [];
    memory.guest.writeInto = (address, count, make, unit)=>writeInto(address, count,
        (part, offset)=>{
            writes.push(part.length);
            make(part, offset);
        }, unit);
    assert.equal(table._wcsupr_s.handler([at, length + 1]), 0);
    assert.equal(memory.guest.u16(at), 0x0161);
    assert.equal(memory.guest.u16(at + 2), 0x41);
    assert.equal(memory.guest.u16(at + (length - 1) * 2), 0x5a);
    assert.equal(table._wcsset_s.handler([at, length + 1, 0x5678]), 0);
    assert.deepEqual(writes, [MADE_BYTES, 2, MADE_BYTES, 2]);
    assert.equal(memory.guest.u16(at + (length - 1) * 2), 0x5678);
    assert.equal(memory.guest.u16(at + length * 2), 0);
    assert.equal(memory.bytes[at - 1], 0x58);
});

test('the set functions write as they walk, short of the last place', ()=>{
    const { memory, table, bytes } = build();
    const buffer = memory.put('bbb\0');
    assert.equal(table._strnset_s.handler([buffer, 5, 0x61, 2]), 0);
    assert.equal(memory.text(buffer), 'aab');
    memory.writeMemory(buffer + 3, Uint8Array.of(0x62));
    assert.equal(table._strnset_s.handler([buffer, 4, 0x63, 2]), EINVAL);
    assert.equal(bytes(buffer, 4), '\0cbb');
    assert.equal(table._strnset_s.handler([buffer, 0, 0x61, 0]), EINVAL);
    assert.equal(table._strnset_s.handler([0, 0, 0x61, 0]), 0);
    const text = memory.putWide('text');
    assert.equal(table._wcsnset_s.handler([text, 2, 0x61, 3]), EINVAL);
    assert.deepEqual([...memory.bytes.subarray(text, text + 4)], [0, 0, 0x65, 0]);
    const pair = memory.putWide('ab');
    assert.equal(table._wcsset_s.handler([pair, 0, 0x63]), EINVAL);
    assert.equal(memory.wide(pair), 'ab');
    assert.equal(table._wcsset_s.handler([pair, 3, 0x63]), 0);
    assert.equal(memory.wide(pair), 'cc');
});

test('the _*toa_s family writes a sign and the digits from the last', ()=>{
    const { memory, table, filled, bytes } = build();
    const buffer = filled(40);
    assert.equal(table._itoa_s.handler([12345678, buffer, 4, 10]), ERANGE);
    assert.equal(bytes(buffer, 4), '\x00765');
    assert.equal(table._itoa_s.handler([-12345678, buffer, 9, 10]), ERANGE);
    assert.equal(bytes(buffer, 9), '\x0087654321');
    assert.equal(table._itoa_s.handler([12345678, buffer, 9, 10]), 0);
    assert.equal(memory.text(buffer), '12345678');
    assert.equal(table._itoa_s.handler([-8, buffer, 40, 16]), 0);
    assert.equal(memory.text(buffer), 'fffffff8', 'only base ten is signed');
    memory.fillMemory(buffer, 0x58, 40);
    assert.equal(table._itoa_s.handler([0, buffer, 0, 10]), EINVAL);
    assert.equal(bytes(buffer, 1), 'X', 'no room at all is left alone');
    assert.equal(table._itoa_s.handler([0, buffer, 40, 64]), EINVAL);
    assert.equal(bytes(buffer, 1), '\0');
    assert.equal(table._ui64toa_s.handler([0xffffffff, 0xffffffff, buffer, 40, 10]), 0);
    assert.equal(memory.text(buffer), '18446744073709551615');
    assert.equal(table._i64toa_s.handler([0xffffffff, 0xffffffff, buffer, 40, 10]), 0);
    assert.equal(memory.text(buffer), '-1');
});

test('memcpy_s makes no buffer of the program\'s length: a large room is zeroed, a large copy'
    + ' moved, a chunk at a time', ()=>{
    const size = 32 << 20;
    const memory = fakeMemory(0x10000, 2 * size + 0x20000);
    let largest = 0;
    const errno = /** @type {number[]} */ ([]);
    // What is written a chunk at a time is counted; a fill is the memory
    // layer's own, in place, and only the host's growth says it made nothing.
    const table = /** @type {Record<string, any>} */ (createSecureFunctions({
        guest: { ...memory.guest, writeInto: (address, length, make)=>writeMade((at, bytes)=>{
            largest = Math.max(largest, bytes.length);
            memory.guest.setBytes(at, bytes);
        }, address, length, make) },
        errno: code=>errno.push(code),
    }));
    const dest = 0x10000;
    const source = dest + size;
    memory.bytes.fill(0x58, dest, dest + size);
    memory.bytes.fill(0x41, source, source + size);
    const before = process.memoryUsage().arrayBuffers;
    assert.equal(table.memcpy_s.handler([dest, size, source, size + 1]), ERANGE);
    const grown = process.memoryUsage().arrayBuffers - before;
    assert.deepEqual(errno, [ERANGE]);
    assert.ok(memory.bytes.subarray(dest, dest + size).every(byte=>byte === 0), 'zeroed whole');
    assert.ok(largest <= 0x10000, `written ${largest} bytes at once`);
    assert.ok(grown < 4 << 20, `the host grew by ${grown} bytes`);
    assert.equal(table.memcpy_s.handler([dest, size, source, size]), 0);
    assert.ok(memory.bytes.subarray(dest, dest + size).every(byte=>byte === 0x41), 'copied whole');
    assert.ok(largest <= 0x10000, `written ${largest} bytes at once`);
});

test('at 64 bits past 4 GiB: a buffer whose low dword is zero is no null, its units read whole',
    ()=>{
        const base = 0x100000000;
        const bytes = new Uint8Array(0x1000);
        const errno = /** @type {number[]} */ ([]);
        const table = /** @type {Record<string, any>} */ (createSecureFunctions({
            guest: guestWindow(bytes, { base, pointerSize: 8 }), errno: code=>errno.push(code),
        }, { inGuest: false }));
        /** @param {number} at @param {string} text */
        const put = (at, text)=>bytes.set([...text, '\0'].map(c=>c.charCodeAt(0)), at - base);
        /** @param {number} at @param {number} count */
        const text = (at, count)=>String.fromCharCode(...bytes.subarray(at - base,
            at - base + count));
        put(base, 'mixed Case');
        assert.equal(table._strupr_s.handler([base, 16]), 0);
        assert.equal(text(base, 11), 'MIXED CASE\0', 'folded where it lies');
        assert.equal(table._strset_s.handler([base, 16, 0x2a]), 0);
        assert.equal(text(base, 11), '**********\0');
        put(base + 0x100, 'copied');
        assert.equal(table.strcpy_s.handler([base, 16, base + 0x100]), 0);
        assert.equal(text(base, 7), 'copied\0');
        assert.equal(table.strcat_s.handler([base, 16, base + 0x100]), 0);
        assert.equal(text(base, 13), 'copiedcopied\0');
        assert.equal(table._itoa_s.handler([-42, base, 16, 10]), 0);
        assert.equal(text(base, 4), '-42\0');
        assert.equal(table.memcpy_s.handler([base + 0x200, 8, base + 0x100, 6]), 0);
        assert.equal(text(base + 0x200, 6), 'copied');
        assert.deepEqual(errno, []);
    });

test('overlapping copies grow the prefix in guest memory without a string-sized buffer', ()=>{
    const bytes = new Uint8Array(0x40000);
    const original = guestWindow(bytes);
    const guest = { ...original, writeInto: ()=>assert.fail('staged the output'),
        setBytes: ()=>assert.fail('staged the string'),
        /** @param {number} at @param {number} length */
        view(at, length){
            assert.ok(length <= 3, 'only the prefix may be borrowed');
            return original.view(at, length);
        } };
    const fns = createSecureFunctions({ guest }, { inGuest: false });
    const from = 0xfffe;
    const size = 0x20001;
    bytes.set([65, 66, 67], from);
    assert.equal(fns.strcpy_s.handler([from + 3, size, from]), ERANGE);
    for (let i = 1; i < size; i++)
    {
        assert.equal(bytes[from + 3 + i], 65 + i % 3);
    }
    assert.equal(bytes[from + 3], 0);
    assert.equal(bytes[from + 3 + size], 0);
    bytes.set([65, 66, 0], from);
    assert.equal(fns.strcpy_s.handler([from - 1, 3, from]), 0);
    assert.deepEqual([...bytes.subarray(from - 1, from + 2)], [65, 66, 0]);
});

test('a forward copy checks the entire destination before the first write', ()=>{
    const bytes = new Uint8Array(64).fill(0x58);
    const guest = guestWindow(bytes);
    bytes[8] = 65;
    const fns = createSecureFunctions({ guest: { ...guest,
        /** @param {number} at @param {number} size @param {string} mode */
        assertRange(at, size, mode){
            if (mode === 'write')
            {
                assert.equal(at, 9);
                assert.equal(size, 24);
                throw new RangeError('read-only tail');
            }
        },
    } }, { inGuest: false });
    assert.throws(()=>fns.strcpy_s.handler([9, 24, 8]), /read-only tail/);
    assert.equal(bytes[9], 0x58);
});

/** @param {{ bytes: Uint8Array }} memory @param {number} at */
const u16 = (memory, at)=>new DataView(memory.bytes.buffer).getUint16(at, true);

test('the wide _*tow_s write the same text in units, and refuse as the narrow ones do', ()=>{
    const { memory, table } = build();
    const buffer = memory.allocate(64);
    const text = ()=>String.fromCharCode(...Array.from({ length: 12 }, (_, index)=>
        u16(memory, buffer + index * 2))).split('\0')[0];
    memory.bytes.fill(0xcc, buffer, buffer + 64);
    assert.equal(table._itow_s.handler([-12345, buffer, 7, 10]), 0);
    assert.equal(text(), '-12345');
    assert.equal(u16(memory, buffer + 14), 0xcccc, 'nothing past the terminator');
    assert.equal(table._ultow_s.handler([-1, buffer, 12, 16]), 0);
    assert.equal(text(), 'ffffffff');
    assert.equal(table._i64tow_s.handler([0, 1, buffer, 12, 10]), 0);
    assert.equal(text(), '4294967296');
    assert.equal(table._ui64tow_s.handler([-1, -1, buffer, 4, 16]), ERANGE, 'a size in units');
    assert.equal(u16(memory, buffer), 0);
    assert.equal(table._itow_s.handler([1, buffer, 8, 1]), EINVAL);
    assert.equal(table._itow_s.handler([1, 0, 8, 10]), EINVAL);
});

test('wmemcpy_s and wmemmove_s count units, and only the copy clears what it refuses', ()=>{
    const { memory, table } = build();
    const [from, to] = [memory.allocate(16), memory.allocate(16)];
    memory.bytes.fill(0x11, from, from + 16);
    const fresh = ()=>memory.bytes.fill(0xcc, to, to + 16);
    fresh();
    assert.equal(table.wmemcpy_s.handler([to, 4, from, 3]), 0);
    assert.deepEqual([u16(memory, to + 4), u16(memory, to + 6)], [0x1111, 0xcccc]);
    assert.equal(table.wmemcpy_s.handler([to, 4, from, 5]), ERANGE);
    assert.deepEqual([u16(memory, to + 6), u16(memory, to + 8)], [0, 0xcccc]);
    fresh();
    assert.equal(table.wmemmove_s.handler([to, 4, from, 5]), ERANGE);
    assert.equal(u16(memory, to), 0xcccc, 'left as it was');
    assert.equal(table.wmemmove_s.handler([to, 4, 0, 1]), EINVAL);
});
