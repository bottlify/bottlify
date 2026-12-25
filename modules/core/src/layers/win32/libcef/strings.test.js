/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An older framework's string exports, which a program built against it
 * imports (Half-Life's chromehtml.dll): the wide form is UTF-16 on Windows, and
 * a list's copy is a list of its own.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOver } from '../common/guest.fixture.js';
import { shapeOf } from '../../../system/signature.js';
import { createCefObjects } from './objects.js';
import { createCefStrings } from './strings.js';

/**
 * A guest memory of 64 KiB with a bump allocator, at `origin`.
 *
 * @param {4 | 8} [pointerSize] @param {number} [origin]
 */
function hostOver(pointerSize = 4, origin = 0){
    const bytes = new Uint8Array(1 << 16);
    let next = origin + 0x1000;
    return {
        bytes,
        guest: guestOver(bytes, pointerSize, [], 0, origin),
        allocate: (/** @type {number} */ size)=>{
            const at = next;
            next += (size + 15) & ~15;
            return at;
        },
        free: ()=>{},
        register: ()=>0x9000,
    };
}

test('the CEF bridge distinguishes caller addresses from sizes before allocating', ()=>{
    const host = hostOver(8);
    const { exports } = createCefStrings(host);
    assert.deepEqual(shapeOf(exports.cef_string_utf8_set).addresses, [0, 2]);
    assert.deepEqual(shapeOf(exports.cef_string_wide_to_utf8).addresses, [0, 2]);
    assert.equal(shapeOf(exports.cef_string_list_alloc).returns, 'pointer');
    host.allocate = ()=>assert.fail('an invalid argument consumed memory');
    assert.throws(()=>exports.cef_string_utf8_set.handler([0x100, 8, 0xfffc, 1]));
    assert.throws(()=>exports.cef_string_utf8_set.handler([0xfffc, 8, 0x100, 1]));
});

test('one MiB CEF strings compare across differently aligned frames', ()=>{
    const host = hostOver();
    const length = 1 << 20;
    const bytes = new Uint8Array(2 * length + 0x4000);
    const guest = guestOver(bytes);
    const fold = guest.foldBytes;
    let pieces = 0;
    guest.foldBytes = (address, count, take, seed)=>{
        for (let at = 0; at < count;)
        {
            const size = Math.min(count - at, 4096 - ((address + at) % 4096));
            pieces++;
            seed = fold(address + at, size, (value, offset, part)=>take(value, at, part), seed);
            at += size;
        }
        return seed;
    };
    guest.u8 = ()=>assert.fail('per-byte read');
    guest.snapshot = ()=>assert.fail('copied string');
    const { exports } = createCefStrings({ ...host, guest });
    const left = 0x1001;
    const right = left + length + 13;
    const compare = ()=>exports.cef_string_utf8_cmp.handler([32, 64]);
    guest.set32s(32, [left, length, 0]);
    guest.set32s(64, [right, length, 0]);
    assert.equal(compare(), 0);
    assert.ok(pieces > 500 && pieces < 800);
    bytes[left + length - 1] = 1;
    assert.equal(compare(), 1);
    bytes[right + 4093] = 3;
    assert.equal(compare(), -1);
});

test('a UTF-8 replacement can use the old string up to its last byte', ()=>{
    const host = hostOver();
    const { guest } = host;
    const { exports } = createCefStrings(host);
    const set = exports.cef_string_utf8_set.handler;
    const compare = exports.cef_string_utf8_cmp.handler;
    const a = 0x200;
    const b = 0x220;
    host.bytes.set([97, 98, 99, 0], 0x100);
    assert.equal(set([0x100, -1, a, 1]), 1);
    const first = guest.ptr(a);
    Object.assign(host, { free: (/** @type {number} */ at)=>guest.fill(at, 0xcc, 4) });
    assert.equal(set([first + 1, 2, a, 1]), 1);
    assert.equal(guest.u8(first), 0xcc);
    assert.equal(set([0x101, 2, b, 0]), 1);
    assert.equal(compare([a, b]), 0);
    guest.set8(0x102, 98);
    assert.equal(compare([a, b]), 1);
    const kept = guest.ptr(a);
    host.allocate = ()=>0;
    assert.equal(set([0x100, 1, a, 1]), 0);
    assert.equal(guest.ptr(a), kept);
});

test('a CEF string decodes UTF-8 split at any byte and resets between calls', ()=>{
    const host = hostOver();
    const { guest } = host;
    const fold = guest.foldBytes;
    guest.foldBytes = (address, length, take, seed)=>{
        for (let i = 0; i < length; i++)
        {
            seed = fold(address + i, 1, (value, offset, part)=>take(value, i, part), seed);
        }
        return seed;
    };
    const strings = createCefStrings(host);
    host.bytes.set([0xf0, 0x9f, 0x98, 0x80, 0], 0x100);
    assert.equal(strings.utf8At(0x100, -1), '😀');
    assert.equal(strings.utf8At(0x100, 2), '\ufffd');
    assert.equal(strings.utf8At(0x100, 4), '😀');
});

test('utf8 to wide writes the UTF-16 string, and wide_clear empties it', ()=>{
    const host = hostOver();
    const { exports } = createCefStrings(host);
    host.bytes.set(new TextEncoder().encode('Steam'), 0x100);
    const out = 0x200;
    assert.equal(exports.cef_string_utf8_to_wide.handler([0x100, 5, out]), 1);
    const view = new DataView(host.bytes.buffer);
    const [chars, length] = [view.getUint32(out, true), view.getUint32(out + 4, true)];
    assert.equal(length, 5);
    const text = new Uint16Array(host.bytes.slice(chars, chars + 10).buffer);
    assert.equal(String.fromCharCode(...text),
        'Steam');
    exports.cef_string_wide_clear.handler([out]);
    assert.equal(view.getUint32(out + 4, true), 0, 'cleared');
});

test('a list copied is a list of its own with the same strings', ()=>{
    const host = hostOver();
    const { exports } = createCefStrings(host);
    host.bytes.set(new TextEncoder().encode('a'), 0x100);
    exports.cef_string_utf8_to_wide.handler([0x100, 1, 0x200]);
    const list = exports.cef_string_list_alloc.handler([]);
    exports.cef_string_list_append.handler([list, 0x200]);
    const copy = exports.cef_string_list_copy.handler([list]);
    assert.notEqual(copy, list);
    assert.equal(exports.cef_string_list_size.handler([copy]), 1);
    exports.cef_string_list_append.handler([list, 0x200]);
    assert.equal(exports.cef_string_list_size.handler([copy]), 1, 'the copy keeps its own');
});

test('past 4 GiB a 64-bit string, list and object hold their pointers whole', ()=>{
    const origin = 2 ** 32 + 0x100000;
    const host = hostOver(8, origin);
    const { guest } = host;
    const { exports } = createCefStrings(host);
    guest.writeAnsi(origin + 0x100, 'Steam');
    const out = origin + 0x200;
    // cef_string_t at 8 bytes: str, length and dtor a pointer each.
    assert.equal(exports.cef_string_utf8_to_wide.handler([origin + 0x100, 5, out]), 1);
    assert.equal(guest.ptr(out + 8), 5);
    assert.equal(guest.wstr(guest.ptr(out)), 'Steam');
    assert.equal(guest.ptr(out + 16), 0x9000, 'its own destructor');
    const list = exports.cef_string_list_alloc.handler([]);
    exports.cef_string_list_append.handler([list, out]);
    assert.equal(exports.cef_string_list_size.handler([list]), 1, 'a handle past 4 GiB found');

    const objects = createCefObjects(host);
    objects.define('t', [{ sig: 'int run(void *self, int code)', handler: ()=>0 }]);
    const made = objects.make('t', { held: 1 });
    assert.deepEqual([guest.ptr(made), guest.ptr(made + 8), guest.ptr(made + 40)],
        [48, 0x9000, 0x9000], 'size, add_ref and the first call, a pointer each');
    assert.deepEqual(objects.stateOf(made), { held: 1 });
});
