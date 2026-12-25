/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { collectionsOf, regionsOf } from './webkit.mjs';

const MB = 1048576;

test('a process\'s pages go to what their mapping is, by its kind and size', ()=>{
    const map = (/** @type {number} */ from, /** @type {number} */ mb, /** @type {string} */ how,
        /** @type {number} */ inode, /** @type {number} */ rss)=>[
        `${from.toString(16)}-${(from + mb * MB).toString(16)} ${how} 00000000 00:00 ${inode}`,
        `Rss:            ${rss} kB`];
    const at = regionsOf([...map(0x1000000, 1, 'r-xp', 77, 100),
        ...map(0x2000000, 64, 'rwxp', 0, 200),
        ...map(0x10000000, 512, 'rw-p', 0, 300), ...map(0x40000000, 32, 'rw-p', 0, 400),
        ...map(0x50000000, 2, 'rw-p', 0, 500), ...map(0x60000000, 1, 'rw-p', 0, 600),
        ...map(0x70000000, 1, 'rw-p', 0, 0)].join('\n'));
    assert.deepEqual(at, { files: 100 * 1024, code: 200 * 1024, over256: 300 * 1024,
        to256: 400 * 1024, to16: 500 * 1024, to1: 600 * 1024, count: 6 });
});

test('the engine\'s log is read heap by heap: what stood between two, what a full one left', ()=>{
    const log = ['1.0 Requesting GC because bytes allocated this cycle: 5000 exceed bytes allowed:'
        + ' 4000 normal bytes: 3000 oversized bytes: 2000 last oversized: 1',
    '1.0 [GC<0xa>: START M 9000kb => FullCollection, ca=1.0kb h=2.0kb a=0kb hf=0.000 v=0kb (C:0)'
        + ' o=0 b=1 i#1:N<Cs> tp=0.3ms 1+0 p=1.500000ms (max 11.0)...]',
    '1.1 [GC<0xa>: C a=1kb v=40kb (C:2) i#2 v=50kb (C:3) => 60kb, p=2.500000ms (max 11.0),'
        + ' cycle 3.0ms END]', '1.1 GC END!', '1.1 [GC<0xa>: finalize 9.000000ms]',
    '2.0 [GC<0xb>: START M 100kb => EdenCollection, v=7kb => 90kb, p=0.500000ms (max 1.0) END]',
    '3.0 Requesting GC because bytes allocated this cycle: 1 exceed bytes allowed: 1 normal bytes:'
        + ' 8000 oversized bytes: 0 last oversized: 0',
    '3.0 [GC<0xa>: START M 100kb => EdenCollection, v=70kb => 90kb, p=1.000000ms (max 2.0) END]',
    '3.1 something else'];
    assert.deepEqual(collectionsOf(log), [
        { heap: '0xa', count: 2, full: 1, alive: 50 * 1024, made: 8000, pauses: 5, longest: 2.5 },
        { heap: '0xb', count: 1, full: 0, alive: 0, made: 0, pauses: 0.5, longest: 0.5 }]);
});

test('without a program it says so and fails, and gives no figure', ()=>{
    const { stdout, stderr, status } = spawnSync(process.execPath,
        [fileURLToPath(new URL('./webkit.mjs', import.meta.url))], { encoding: 'utf8' });
    assert.equal(status, 1);
    assert.match(stderr, /^not measured: /);
    assert.equal(stdout, '');
});

test('a browser it does not know is refused by name', ()=>{
    const { stdout, stderr, status } = spawnSync(process.execPath,
        [fileURLToPath(new URL('./webkit.mjs', import.meta.url)), 'doom3', '--browser', 'opera'],
        { encoding: 'utf8' });
    assert.equal(status, 1);
    assert.match(stderr, /--browser opera: webkit or chrome/);
    assert.equal(stdout, '');
});
