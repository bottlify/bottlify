/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createErrorFunctions, messageOf } from './errors.js';
import { fakeMemory } from './harness.test.js';

const build = ()=>{
    const memory = fakeMemory();
    const cells = { errno: 9, doserrno: 5 };
    const table = /** @type {Record<string, any>} */ (createErrorFunctions({
        guest: memory.guest,
        allocate: memory.allocate,
        errno: ()=>cells.errno,
        setErrno: code=>{
            cells.errno = code;
        },
        doserrno: ()=>cells.doserrno,
        setDoserrno: code=>{
            cells.doserrno = code;
        },
    }));
    return { memory, table, cells };
};

test('_get_errno and _get_doserrno read the cells, and refuse no pointer', ()=>{
    const { memory, table, cells } = build();
    const out = memory.allocate(4);
    assert.equal(table._get_errno.handler([out]), 0);
    assert.equal(memory.u32(out), 9);
    assert.equal(table._get_doserrno.handler([out]), 0);
    assert.equal(memory.u32(out), 5);
    assert.equal(table._get_errno.handler([0]), 22);
    assert.equal(cells.errno, 9, 'errno left for the caller to read');
    assert.equal(table._set_errno.handler([34]), 0);
    assert.equal(table._set_doserrno.handler([2]), 0);
    assert.deepEqual(cells, { errno: 34, doserrno: 2 });
});

test('strerror and strerror_s say what an errno means', ()=>{
    const { memory, table, cells } = build();
    assert.equal(memory.text(table.strerror.handler([2])), 'No such file or directory');
    assert.equal(memory.text(table.strerror.handler([1000])), 'Unknown error');
    assert.equal(messageOf(42), 'Illegal byte sequence');
    const buffer = memory.allocate(32);
    memory.fillMemory(buffer, 0x58, 32);
    assert.equal(table.strerror_s.handler([buffer, 0, 0]), 22);
    assert.equal(memory.text(buffer).slice(0, 1), 'X', 'nothing written');
    assert.equal(cells.errno, 22);
    assert.equal(table.strerror_s.handler([buffer, 2, 0]), 0, 'cut short, and no error');
    assert.equal(memory.text(buffer), 'N');
    assert.equal(table.strerror_s.handler([buffer, 32, 0]), 0);
    assert.equal(memory.text(buffer), 'No error');
});

test('the wide forms, and a program\'s own words before the message of its errno', ()=>{
    const { memory, table, cells } = build();
    const words = memory.allocate(16);
    const buffer = memory.allocate(64);
    memory.guest.W.write(words, 'open');
    assert.equal(memory.guest.W.read(table._wcserror.handler([2])), 'No such file or directory');
    cells.errno = 13;
    assert.equal(memory.guest.W.read(table.__wcserror.handler([words])),
        'open: Permission denied\n');
    assert.equal(memory.text(table._strerror.handler([0])), 'Permission denied\n');
    assert.equal(table.__wcserror_s.handler([buffer, 6, words]), 0);
    assert.equal(memory.guest.W.read(buffer), 'open:');
    assert.equal(table._wcserror_s.handler([0, 6, 2]), 22);
});

test('_sys_errlist and _sys_nerr are variables holding the messages and their count', ()=>{
    const { table } = build();
    const count = table._sys_nerr.data();
    assert.equal(new DataView(count.buffer).getInt32(0, true), 43);
    const bytes = table._sys_errlist.data();
    // Each pointer is filled when the image is placed, from its offset in the variable.
    const pointed = (/** @type {number} */ code)=>{
        const { offset } = table._sys_errlist.pointers[code];
        return new TextDecoder().decode(bytes.subarray(offset, bytes.indexOf(0, offset)));
    };
    assert.equal(table._sys_errlist.pointers.length, 43);
    assert.deepEqual(table._sys_errlist.pointers[2].at, 8);
    assert.equal(pointed(2), 'No such file or directory');
    assert.equal(pointed(42), 'Illegal byte sequence');
});

test('__sys_errlist and __sys_nerr answer the variables\' addresses, placed or not', ()=>{
    const { memory, table } = build();
    const count = table.__sys_nerr.handler([]);
    assert.equal(memory.u32(count), 43);
    assert.equal(table.__sys_nerr.handler([]), count, 'one cell');
    const list = table.__sys_errlist.handler([]);
    assert.equal(memory.text(memory.u32(list + 13 * 4)), 'Permission denied');
});
