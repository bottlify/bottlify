/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * check-copies.mjs's reading of one file: which reads and duplicates it counts
 * as copies of each kind, and which it leaves. The sweep over the layers is the
 * check itself (`npm run check:boundaries`).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { occurrences } from './check-copies.mjs';

test('a guest read handed straight to a call, kept in a field, or read for one value', ()=>{
    const code = [
        'decode(host.readMemory(at, 16), 4);',
        'device.upload(0, guest.readBytes(base, size));',
        'const header = { bits: memory.readMemory(at + 4, size) };',
        'this.bytes = guest.snapshot(base, length);',
        'cache[key] = port.readBytes(at, 8);',
        'const mask = memory.readMemory(at, 2)[0];',
    ].join('\n');
    assert.deepEqual(occurrences(code),
        { 'read handed': 2, 'read kept': 3, 'read indexed': 1 });
});

test('a read stored in a variable for later, or one branch of a choice, is counted', ()=>{
    const code = [
        'const bytes = host.readMemory(at, size);',
        'let header = guest.readBytes(base, 16);',
        'bytes = guest.snapshot(base, length);',
        'const data = at === 0 ? null : host.readMemory(at, size);',
        'const blob = (size === 0',
        '    ? null',
        '    : memory.readMemory(at, size));',
    ].join('\n');
    assert.deepEqual(occurrences(code), { 'read stored': 3, 'read branched': 2 });
});

test('a read into a given array, a frame\'s snapshot, a view, a read copied again and a'
    + ' definition are not counted', ()=>{
    const code = [
        'guest.snapshot(base, length, into);',
        'const shot = frame.snapshot(target);',
        'const read = frame.snapshot(target, pixels=>lay(pixels));',
        'draw(guest.view(base, size));',
        'keep(host.readMemory(at, 4).slice());',
        'function readBytes(address, length){ return copy(address, length); }',
        '// decode(host.readMemory(at, 16));',
        "const text = 'push(readBytes(a, b))';",
        'if (a == readU32(at)) {}',
    ].join('\n');
    assert.deepEqual(occurrences(code), {});
});

test('a typed array duplicated into a message or a GPU write is a copy posted', ()=>{
    const code = [
        'port.postMessage({ type: "frame", bytes: pixels.slice() }, []);',
        'queue.writeBuffer(buffer, 0, data.slice(0, size));',
        'worker.post(structuredClone(state));',
        'queue.writeTexture(target, Uint8Array.from(rows), layout, size);',
        'queue.writeBuffer(buffer, 0, data, 0, size);',
        'port.postMessage({ bytes }, [bytes.buffer]);',
    ].join('\n');
    assert.deepEqual(occurrences(code), { 'copy posted': 4 });
});
