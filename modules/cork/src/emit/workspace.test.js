/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { createMemory } from '@bottlify/cellar';
import { random } from '../testing/sequences.js';
import {
    closeTables, f64Table, i32Table, lastingI32Table, openTables, optionalTables, placeWorkspace,
    placeWorkspaceIn, placeWorkerWorkspace,
    releaseWorkspace, u8Table, workspaceMost, workspacePlaced, workspaceTranslation,
} from './workspace.js';

test('a thread with no workspace placed refuses to translate, naming the thread', async()=>{
    const url = new URL('./workspace.js', import.meta.url).href;
    const worker = new Worker(`const { parentPort } = require('node:worker_threads');
        import(${JSON.stringify(url)}).then(w=>{
            try { w.openTables(); parentPort.postMessage('translated'); }
            catch (e) { parentPort.postMessage(e.message); } });`,
    { eval: true, name: 'emitter' });
    const said = await new Promise(resolve=>worker.once('message', resolve));
    await worker.terminate();
    assert.match(String(said), /no translation workspace was placed on thread 'emitter'/);
});

test('a table taken outside every scope is an error', ()=>{
    assert.throws(()=>i32Table(1), /outside a scope of tables/);
});

test('tables are zeroed and aligned; a scope gives back what was taken in it, the outermost all',
    ()=>{
        const memory = new SharedArrayBuffer(4096);
        placeWorkspace(memory, 64, 1024, ()=>{
            throw new Error('grew');
        }, ()=>{});
        try
        {
            openTables();
            const bytes = u8Table(3);
            bytes.fill(7);
            const ints = i32Table(4);
            assert.equal(bytes.byteOffset, 64);
            assert.equal(ints.byteOffset, 72, 'an i32 table starts on 8 bytes');
            openTables();
            const inner = f64Table(2);
            assert.equal(inner.byteOffset, 88);
            closeTables();
            assert.equal(i32Table(1).byteOffset, 88, 'the inner scope\'s bytes are taken again');
            ints[0] = -1;
            closeTables();
            openTables();
            const again = i32Table(4);
            assert.equal(again.byteOffset, 64, 'the next outermost scope starts over');
            assert.deepEqual([...again], [0, 0, 0, 0], 'a table is zero, whatever was there');
            assert.equal(again.buffer, memory);
            closeTables();
        }
        finally
        {
            releaseWorkspace();
        }
    });

test('optional tables roll back both ends without hiding other errors', ()=>{
    placeWorkerWorkspace(new WebAssembly.Memory({ initial: 1 }), 0, 256);
    openTables();
    try
    {
        const low = i32Table(8).fill(1);
        const high = lastingI32Table(8).fill(2);
        assert.equal(optionalTables(()=>{
            i32Table(8);
            lastingI32Table(16);
            return i32Table(1);
        }), null);
        assert.throws(()=>optionalTables(()=>{ throw new Error('broken'); }), /broken/);
        const middle = i32Table(48).fill(3);
        assert.equal(middle.byteOffset, 32);
        assert.ok(low.every(word=>word === 1));
        assert.ok(high.every(word=>word === 2));
    }
    finally
    {
        closeTables();
        releaseWorkspace();
    }
});

test('a translation past its range goes on in a larger one, the first given back at the end',
    ()=>{
        const memory = new SharedArrayBuffer(1 << 16);
        /** @type {number[]} */
        const given = [];
        /** @type {number[]} */
        const asked = [];
        placeWorkspace(memory, 0, 256, bytes=>{
            asked.push(bytes);
            return { buffer: memory, offset: 4096, bytes };
        }, offset=>given.push(offset));
        try
        {
            openTables();
            const first = i32Table(48);
            first.fill(5);
            openTables();
            const second = i32Table(48);
            assert.equal(second.byteOffset, 4096, 'the rest lies in the larger range');
            assert.ok(asked[0] >= 512, `asked ${asked[0]}, twice the range at least`);
            closeTables();
            assert.deepEqual([...first.subarray(0, 2)], [5, 5], 'the tables before stay');
            assert.equal(i32Table(1).byteOffset, 4096 + 192,
                'a scope begun in the outgrown range takes nothing back');
            assert.deepEqual(given, [], 'nothing given back while the translation runs');
            closeTables();
            assert.deepEqual(given, [0]);
            assert.equal(workspaceMost(), 192 + 192 + 8, 'the most counts both ranges');
            openTables();
            assert.equal(i32Table(1).byteOffset, 4096);
            closeTables();
        }
        finally
        {
            releaseWorkspace();
        }
        assert.deepEqual(given, [0, 4096], 'released, the range it holds goes back');
        assert.equal(workspacePlaced(), false);
    });

test('a lasting table outlives the inner scopes, until the translation ends', ()=>{
    const memory = new SharedArrayBuffer(1 << 16);
    /** @type {number[]} */
    const given = [];
    let grown = 0;
    placeWorkspace(memory, 0, 256, bytes=>{
        grown = bytes;
        return { buffer: memory, offset: 4096, bytes };
    }, offset=>given.push(offset));
    try
    {
        openTables();
        const translation = workspaceTranslation();
        openTables();
        assert.equal(workspaceTranslation(), translation, 'an inner scope is the same translation');
        const lasting = lastingI32Table(8);
        assert.equal(lasting.byteOffset, 256 - 32, 'taken from the range\'s end');
        lasting.fill(9);
        closeTables();
        const scoped = i32Table(50);
        assert.equal(scoped.byteOffset, 0, 'the inner scope gave back only its own');
        assert.deepEqual([...lasting.subarray(0, 2)], [9, 9], 'the inner close kept it');
        const past = lastingI32Table(8);
        assert.equal(past.byteOffset, 4096 + grown - 32, 'one past the range goes on in a larger');
        closeTables();
        assert.deepEqual(given, [0]);
        openTables();
        assert.notEqual(workspaceTranslation(), translation);
        assert.equal(lastingI32Table(8).byteOffset, 4096 + grown - 32, 'the next starts over');
        closeTables();
    }
    finally
    {
        releaseWorkspace();
    }
});

test('a workspace placed in a run lies in its memory, and goes back to it', async()=>{
    const run = await createMemory({ memory: { hot: 4 << 20 } });
    const placesBefore = run.figures().places;
    placeWorkspaceIn(run, 64 << 10);
    try
    {
        openTables();
        const table = i32Table(16);
        assert.equal(table.buffer, run.memory.buffer);
        assert.ok(JSON.stringify(run.figures().places) !== JSON.stringify(placesBefore));
        closeTables();
    }
    finally
    {
        releaseWorkspace();
    }
    assert.deepEqual(run.figures().places, placesBefore);
    await run.close();
});

test('reused table headers match fresh views across scopes and replacement ranges', ()=>{
    const next = random(0x52e7);
    const bytes = 32768;
    const base = 64;
    const sizes = Array.from({ length: 96 }, ()=>Math.floor(next() * 48));
    for (let range = 0; range < 2; range++)
    {
        const memory = new SharedArrayBuffer(base + bytes);
        placeWorkspace(memory, base, bytes, ()=>{
            throw new Error('unexpected growth');
        }, ()=>{});
        try
        {
            for (let pass = 0; pass < 4; pass++)
            {
                openTables();
                try
                {
                    const actual = new Int32Array(memory).fill(-1);
                    const reference = actual.slice();
                    let low = base / 4;
                    let high = low + bytes / 4;
                    for (let i = 0; i < sizes.length; i++)
                    {
                        const length = sizes[i];
                        const lasting = i % 3 === 0;
                        const aligned = length + (length & 1);
                        if (lasting)
                        {
                            high -= aligned;
                        }
                        const start = lasting ? high : low;
                        const table = lasting ? lastingI32Table(length) : i32Table(length);
                        assert.equal(table.buffer, memory);
                        assert.equal(table.byteOffset, start * 4);
                        assert.equal(table.length, length);
                        if (!lasting)
                        {
                            reference.fill(0, start, start + length);
                            low += aligned;
                        }
                        assert.deepEqual(table, reference.subarray(start, start + length));
                        table.fill(i);
                        reference.fill(i, start, start + length);
                    }
                    assert.deepEqual(actual, reference);
                }
                finally
                {
                    closeTables();
                }
            }
        }
        finally
        {
            releaseWorkspace();
        }
    }
});
