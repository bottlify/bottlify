/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GENERATION, HOST, LENGTH, PLACE, SIZE_LOW } from './file-guest.js';
import { WINDOW_BYTES, createFileRows, watchWriters } from './file-rows.js';

/** Rows over a memory of words, and files of so many bytes. @param {{ alone?: boolean }} [how] */
function world({ alone = true } = {}){
    const words = new Map();
    let end = 0x1000;
    const given = new Map();
    const guest = /** @type {any} */ ({
        u32: (/** @type {number} */ at)=>words.get(at) ?? 0,
        set32: (/** @type {number} */ at, /** @type {number} */ value)=>void words.set(at, value),
        fill(){}, setBytes(){} });
    const closed = [];
    const volume = watchWriters(/** @type {any} */ ({
        open: (/** @type {string} */ path)=>({ path }),
        close(/** @type {any} */ node){
            closed.push(node);
            this.closedLast(node);
        },
        write: ()=>1, truncate: ()=>1, rename: ()=>true,
        readInto: (/** @type {any} */ _node, /** @type {number} */ at, /** @type {number} */ length)=>
            Math.max(0, Math.min(length, 50_000 - at)),
        sizeOf: ()=>50_000 }), /** @type {any} */ ({
        written: (/** @type {any} */ node)=>rows.written(node),
        writer: (/** @type {any} */ node, /** @type {1 | -1} */ by)=>rows.writer(node, by),
        takeAll: ()=>rows.takeAll() }));
    const rows = createFileRows({ guest,
        compareExchange(at, expected, value){
            const was = guest.u32(at);
            was === expected && guest.set32(at, value);
            return was;
        },
        allocate: bytes=>(end += bytes) - bytes, files: ()=>/** @type {any} */ (volume),
        giveWord: (handle, row)=>void given.set(handle, row), alone: ()=>alone });
    /** @param {string} path @param {any} [more] */
    const open = (path, more = {})=>({ node: volume.open(path, { write: more.write }), position: 0,
        terms: { shareWrite: true }, ...more });
    return { guest, rows, given, volume, open };
}

test('a row given again is of a generation it never had, even while the guest has it, whatever the'
    + ' host did meanwhile; and the file pointer goes with it', ()=>{
    const { guest, rows, given, open } = world();
    const file = open('C:\\a');
    const seen = new Set();
    for (let turn = 0; turn < 200; turn++)
    {
        file.position = (turn * 700) % 40_000 + 64;
        rows.give(4, file, file.position - 64);
        const row = given.get(4);
        const generation = guest.u32(row + GENERATION);
        assert.equal(generation & HOST, 0);
        assert.ok(!seen.has(generation), `turn ${turn}: ${generation} once more`);
        seen.add(generation);
        assert.deepEqual([guest.u32(row + SIZE_LOW), guest.u32(row + LENGTH) <= WINDOW_BYTES],
            [50_000, true]);
        // The guest goes on by ten, and the host asks after it.
        const before = file.position;
        guest.set32(row + PLACE, guest.u32(row + PLACE) + 10);
        rows.taken(file);
        assert.equal(file.position, before + 10);
        assert.equal(guest.u32(row + GENERATION) & HOST, HOST);
    }
});

test('no row for an open that writes, is overlapped or unbuffered, of a file with a writer, or'
    + ' beside another process', ()=>{
    const { rows, given, open, volume } = world();
    const tried = (/** @type {any} */ file)=>{
        given.clear();
        file.position = 8;
        rows.give(8, file, 0);
        rows.taken(file);
        return given.has(8);
    };
    assert.equal(tried(open('C:\\a')), true);
    assert.equal(tried(open('C:\\a', { overlapped: true })), false);
    assert.equal(tried(open('C:\\a', { mode: 0x8 })), false);
    const reader = open('C:\\a');
    const writer = open('C:\\a', { write: true });
    assert.equal(tried(writer), false);
    assert.equal(tried(reader), false);
    volume.close(writer.node);
    assert.equal(tried(reader), true);
    const beside = world({ alone: false });
    const file = beside.open('C:\\a');
    file.position = 8;
    beside.rows.give(8, file, 0);
    assert.equal(beside.given.size, 0);
});

test('more opens than rows: the one longest unused gives its row up, its file pointer kept', ()=>{
    const { rows, open, guest, given } = world();
    const files = Array.from({ length: 20 }, (_, k)=>open(`C:\\${k}`));
    files.forEach((file, k)=>{
        file.position = 100 + k;
        rows.give(4 * (k + 1), file, 0);
    });
    assert.equal(new Set(given.values()).size, 16);
    assert.deepEqual(files.map(({ position })=>position), files.map((_, k)=>100 + k));
    guest.set32(given.get(80) + PLACE, 500);
    rows.takeAll();
    assert.equal(files[19].position, 500, 'the last had a row still');
});
