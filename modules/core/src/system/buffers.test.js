/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { BUFFERS_KEY, LISTED_BYTES, buffersListed, buffersTable, heldBuffers, listedFrom,
    noteBuffer, ownedBuffer, ownedMemory, runBuffers, watchBuffers, watchingBuffers }
    from './buffers.js';

const MIB = 0x100000;

test('off, nothing is recorded and the constructors are the plain ones', ()=>{
    const plain = Uint8Array;
    assert.equal(watchingBuffers(), false);
    const kept = ownedBuffer({ layer: 'test', purpose: 'off' }, 2 * MIB);
    assert.equal(kept.byteLength, 2 * MIB);
    assert.deepEqual(buffersListed(), []);
    assert.equal(buffersTable().status, 'off');
    assert.equal(Uint8Array, plain);
});

test('watched: named buffers with their owner, unnamed ones with their site, small ones not', ()=>{
    const stop = watchBuffers('engine');
    try
    {
        const shared = ownedBuffer({ layer: 'graphics', purpose: 'lend stash', kind: 'engine' },
            2 * MIB, { shared: true });
        const small = ownedBuffer({ layer: 'graphics', purpose: 'small' }, LISTED_BYTES - 1);
        const memory = ownedMemory({ layer: 'cpu', purpose: 'guest memory', kind: 'guest' },
            { initial: 32, maximum: 64 });
        const unnamed = new Uint8Array(3 * MIB);
        const view = new Uint8Array(unnamed.buffer, 0, 16);
        const copy = unnamed.slice(0, 1.5 * MIB);
        const foreign = new SharedArrayBuffer(MIB);
        noteBuffer({ layer: 'cellar', purpose: 'segment', kind: 'cache' }, foreign);
        noteBuffer({ layer: 'cellar', purpose: 'segment', kind: 'cache' }, foreign);
        const listed = buffersListed();
        assert.deepEqual(listed.map(one=>[one.layer, one.purpose, one.bytes, one.named]), [
            ['system', 'unnamed', 3 * MIB, false],
            ['graphics', 'lend stash', 2 * MIB, true],
            ['cpu', 'guest memory', 2 * MIB, true],
            ['system', 'unnamed typed array copy', 1.5 * MIB, false],
            ['cellar', 'segment', MIB, true],
        ]);
        assert.match(String(listed[0].site), /buffers\.test\.js/);
        assert.equal(listed.find(one=>one.purpose === 'lend stash')?.shared, true);
        assert.equal(listed.find(one=>one.purpose === 'guest memory')?.kind, 'guest');
        // The instances are the plain classes', a view makes no buffer of its own.
        assert.equal(Object.getPrototypeOf(unnamed), Uint8Array.prototype);
        assert.ok(unnamed instanceof Uint8Array && view.buffer === unnamed.buffer);
        // A memory grown is listed at its length now.
        memory.grow(16);
        assert.equal(buffersListed().find(one=>one.purpose === 'guest memory')?.bytes, 3 * MIB);
        // A buffer handed away is no longer this thread's.
        structuredClone(unnamed.buffer, { transfer: [unnamed.buffer] });
        assert.equal(buffersListed().some(one=>one.bytes === 3 * MIB && !one.named), false);
        const table = buffersTable([{ realm: 'graphics worker', layer: 'graphics',
            purpose: 'mirror page', kind: null, bytes: 4 * MIB, shared: false, named: true }]);
        assert.equal(table.metrics.listed?.[0].realm, 'graphics worker');
        assert.equal(table.metrics.bytes, 4 * MIB + 3 * MIB + 2 * MIB + 1.5 * MIB + MIB);
        assert.equal(table.metrics.unnamedBytes, 1.5 * MIB);
        void shared; void small; void copy;
    }
    finally
    {
        stop();
    }
    assert.equal(watchingBuffers(), false);
    assert.deepEqual(buffersListed(), []);
});

test('a holder lists what it holds now, a package found by its key names its own, and the'
    + ' run list takes each thread once', ()=>{
    const stop = watchBuffers('engine');
    try
    {
        const segments = [new SharedArrayBuffer(2 * MIB), null];
        const unlist = heldBuffers({ layer: 'cellar', purpose: 'cache segment', kind: 'cache' },
            ()=>segments);
        // Caught unnamed as it was made, named by its holder when listed.
        segments.push(new SharedArrayBuffer(MIB));
        const packaged = new Uint8Array(MIB);
        /** @type {any} */ (globalThis)[BUFFERS_KEY].note({ layer: 'cork', purpose: 'table' },
            packaged.buffer);
        assert.deepEqual(buffersListed().map(one=>[one.layer, one.purpose, one.bytes, one.named]), [
            ['cellar', 'cache segment', 2 * MIB, true],
            ['cellar', 'cache segment', MIB, true],
            ['cork', 'table', MIB, true],
        ]);
        segments.pop();
        unlist();
        assert.equal(buffersListed().some(one=>one.layer === 'cellar'), false);
        const worker = { realm: 'graphics worker', layer: 'graphics', purpose: 'ring', kind: null,
            bytes: MIB, shared: true, named: true };
        const own = { ...worker, realm: 'engine', purpose: 'own again' };
        const run = runBuffers([[{ name: 'buffers', metrics: { listed: [worker, own] } }],
            null, [{ name: 'buffers', metrics: { listed: [worker] } }]]);
        // The segments outlive their holder's list here: unnamed now, as they are.
        assert.deepEqual(run.metrics.listed?.filter(one=>one.named)
            .map(one=>`${one.realm} ${one.purpose}`), ['engine table', 'graphics worker ring']);
    }
    finally
    {
        stop();
    }
    assert.equal(/** @type {any} */ (globalThis)[BUFFERS_KEY], undefined);
});

test('the watch lists buffers down to the size it is asked for', ()=>{
    assert.equal(listedFrom(true), LISTED_BYTES);
    assert.equal(listedFrom(4096), 4096);
    assert.equal(listedFrom(false), 0);
    assert.equal(listedFrom(undefined), 0);
    const stop = watchBuffers('test', 4096);
    try
    {
        const kept = new ArrayBuffer(8192);
        const listed = buffersListed().filter(one=>one.bytes === 8192);
        assert.equal(listed.length, 1, 'an 8 KiB buffer is listed at a 4 KiB threshold');
        assert.ok(kept.byteLength > 0);
    }
    finally
    {
        stop();
    }
});
