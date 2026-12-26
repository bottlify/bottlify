/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { bytesOf } from './jsc-bytes.mjs';

/** @param {string} name @param {number[]} kilobytes  a collection's each */
const measured = (name, ...kilobytes)=>[`FROM ${name}`, ...kilobytes.map(kb=>
    `[GC<0x1>: START M 100kb => FullCollection, ca=${kb.toFixed(6)}kb h=5kb]`), 'UNTIL'];
const object = measured('control: an object kept', 24, 8);
const nothing = measured('control: nothing', 0.02);

test('a call\'s bytes are those of every collection between its marks', ()=>{
    const log = ['[GC<0x1>: START M 100kb => Eden, ca=900.0kb h=5kb]', ...object, ...nothing,
        '[GC<0x1>: START M 100kb => Eden, ca=900.0kb h=5kb]', ...measured('spread', 10, 20, 2)];
    assert.deepEqual(bytesOf(log.join('\n'), 1024).map(({ name, bytes, collections })=>
        [name, Math.round(bytes), collections]),
    [['control: an object kept', 32, 1], ['control: nothing', 0, 0], ['spread', 32, 2]]);
});

test('a log that does not tell an object from nothing measures nothing', ()=>{
    assert.throws(()=>bytesOf('', 1024), /not measured/);
    assert.throws(()=>bytesOf([...measured('control: an object kept', 0), ...nothing]
        .join('\n'), 1024), /not measured/);
    assert.throws(()=>bytesOf([...object, ...measured('control: nothing', 32)].join('\n'), 1024),
        /not measured/);
});
