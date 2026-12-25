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
    closeTables, f64Table, i32Table, lastingI32Table, LastingWords, leaveWorkspace, openTables,
    optionalTables,
    placeWorkspace, placeWorkspaceIn, placeWorkerWorkspace,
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
            assert.equal(ints.byteOffset, 64 + 128, 'a table starts on 128 bytes');
            openTables();
            const inner = f64Table(2);
            assert.equal(inner.byteOffset, 64 + 256);
            closeTables();
            assert.equal(i32Table(1).byteOffset, 64 + 256,
                'the inner scope\'s bytes are taken again');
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
    placeWorkerWorkspace(new WebAssembly.Memory({ initial: 1 }), 0, 768);
    openTables();
    try
    {
        const low = i32Table(8).fill(1);
        const high = lastingI32Table(8).fill(2);
        assert.equal(optionalTables(()=>{
            i32Table(32);
            lastingI32Table(32);
            return i32Table(1);
        }), null);
        assert.throws(()=>optionalTables(()=>{ throw new Error('broken'); }), /broken/);
        const middle = i32Table(128).fill(3);
        assert.equal(middle.byteOffset, 128);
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
        placeWorkspace(memory, 0, 512, bytes=>{
            asked.push(bytes);
            return { buffer: memory, offset: 4096, bytes };
        }, offset=>given.push(offset));
        try
        {
            openTables();
            const first = i32Table(96);
            first.fill(5);
            openTables();
            const second = i32Table(96);
            assert.equal(second.byteOffset, 4096, 'the rest lies in the larger range');
            assert.ok(asked[0] >= 1024, `asked ${asked[0]}, twice the range at least`);
            closeTables();
            assert.deepEqual([...first.subarray(0, 2)], [5, 5], 'the tables before stay');
            assert.equal(i32Table(1).byteOffset, 4096 + 384,
                'a scope begun in the outgrown range takes nothing back');
            assert.deepEqual(given, [], 'nothing given back while the translation runs');
            closeTables();
            assert.deepEqual(given, [0]);
            assert.equal(workspaceMost(), 384 + 384 + 128, 'the most counts both ranges');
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
        assert.equal(lasting.byteOffset, 256 - 128, 'taken from the range\'s end');
        lasting.fill(9);
        closeTables();
        const scoped = i32Table(32);
        assert.equal(scoped.byteOffset, 0, 'the inner scope gave back only its own');
        assert.deepEqual([...lasting.subarray(0, 2)], [9, 9], 'the inner close kept it');
        const past = lastingI32Table(8);
        assert.equal(past.byteOffset, 4096 + grown - 128, 'one past the range goes on in a larger');
        closeTables();
        assert.deepEqual(given, [0]);
        openTables();
        assert.notEqual(workspaceTranslation(), translation);
        assert.equal(lastingI32Table(8).byteOffset, 4096 + grown - 128, 'the next starts over');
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
    const bytes = 65536;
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
                        const aligned = Math.ceil(length / 32) * 32;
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

test('every kind of table is a view of its own bytes, whichever kept header it takes', ()=>{
    const next = random(0x71e5);
    const memory = new SharedArrayBuffer(1 << 17);
    placeWorkspace(memory, 0, 1 << 17, ()=>{
        throw new Error('unexpected growth');
    }, ()=>{});
    try
    {
        for (let pass = 0; pass < 24; pass++)
        {
            openTables();
            // Few lengths, so a header kept for one kind lies where another is asked for.
            const made = Array.from({ length: 64 }, ()=>{
                const make = [i32Table, u8Table, f64Table][Math.floor(next() * 3)];
                return { make, table: make(1 + Math.floor(next() * 40)) };
            });
            made.forEach(({ make, table }, i)=>{
                assert.equal(table.constructor, { i32Table: Int32Array, u8Table: Uint8Array,
                    f64Table: Float64Array }[make.name]);
                assert.ok(table.every(value=>value === 0));
                table.fill(i + 1);
            });
            made.forEach(({ table }, i)=>assert.ok(table.every(value=>value === i + 1)));
            closeTables();
        }
    }
    finally
    {
        releaseWorkspace();
    }
});

test('lasting words keep what was written as they grow, and take no more than they hold', ()=>{
    placeWorkspace(new SharedArrayBuffer(65536), 0, 65536, ()=>{
        throw new Error('grew');
    }, ()=>{});
    try
    {
        openTables();
        const words = new LastingWords();
        assert.equal(words.room, 0);
        for (let at = 0; at < 1000; at += 3)
        {
            words.reserve(at + 3);
            for (let k = 0; k < 3; k++)
            {
                words.set(at + k, ~(at + k));
            }
            // A scope's tables between: a growing table is not alone in the workspace.
            i32Table(5).fill(1);
        }
        for (let at = 0; at < 1002; at++)
        {
            assert.equal(words.get(at), ~at);
        }
        assert.equal(words.room, 1024);
        assert.equal(words.chunks.reduce((sum, chunk)=>sum + chunk.length, 0), 1024);
        closeTables();
    }
    finally
    {
        releaseWorkspace();
    }
});

/** A run whose places are counted. @param {string} name */
const countedRun = name=>{
    const memory = new WebAssembly.Memory({ initial: 8, maximum: 8, shared: true });
    let at = 0;
    const run = { name, memory, held: 0,
        place(/** @type {number} */ bytes){
            run.held++;
            at += bytes;
            return at - bytes;
        },
        give(){ run.held--; },
        pages: /** @type {any} */ (null) };
    return run;
};

/** The memory a translation's tables lie in now. */
const tablesIn = ()=>{
    openTables();
    try
    {
        return i32Table(4).buffer;
    }
    finally
    {
        closeTables();
    }
};

test('a run\'s last runtime takes the tables with it, and the next run\'s lie in its own memory',
    ()=>{
        const [first, second] = [countedRun('first'), countedRun('second')];
        placeWorkspaceIn(first);
        placeWorkspaceIn(first);
        assert.equal(tablesIn(), first.memory.buffer);
        leaveWorkspace(first);
        assert.equal(tablesIn(), first.memory.buffer, 'another runtime of the run is left');
        leaveWorkspace(first);
        assert.equal(first.held, 0, 'its range is given back');
        assert.equal(workspacePlaced(), false, 'and nothing of the run is held');
        placeWorkspaceIn(second);
        assert.equal(tablesIn(), second.memory.buffer);
        leaveWorkspace(second);
        assert.equal(second.held, 0);
        assert.equal(workspacePlaced(), false);
    });

test('a run that ends before another on its thread leaves the tables to the other', ()=>{
    const [first, second] = [countedRun('first'), countedRun('second')];
    placeWorkspaceIn(first);
    placeWorkspaceIn(second);
    assert.equal(tablesIn(), first.memory.buffer);
    leaveWorkspace(first);
    assert.equal(first.held, 0);
    assert.equal(tablesIn(), second.memory.buffer);
    leaveWorkspace(first);
    assert.equal(tablesIn(), second.memory.buffer, 'a run left twice takes nothing more');
    leaveWorkspace(second);
    assert.equal(workspacePlaced(), false);
});

test('random takes in random scopes lie where one plain sum puts them', ()=>{
    const ALIGN = 128;
    for (let seed = 1; seed <= 40; seed++)
    {
        const next = random(seed);
        const memory = new SharedArrayBuffer(1 << 20);
        let [ends, newest] = [0, 0];
        const grow = (/** @type {number} */ bytes)=>{
            const offset = ends;
            const length = bytes + ALIGN - 1 & -ALIGN;
            ends += length;
            newest = offset;
            return { buffer: memory, offset, bytes: length };
        };
        const first = grow(1024);
        placeWorkspace(memory, first.offset, first.bytes, grow, ()=>{});
        const plain = { base: 0, size: 1024, used: 0, top: 1024, epoch: 0,
            most: workspaceMost(), sum: 0 };
        /** @type {{ used: number, epoch: number }[]} */
        const scopes = [];
        try
        {
            for (let step = 0; step < 200; step++)
            {
                if (ends > 1 << 19)
                {
                    break;
                }
                const what = next(10);
                if (scopes.length === 0 || what < 2 && scopes.length < 6)
                {
                    openTables();
                    scopes.push({ used: plain.used, epoch: plain.epoch });
                }
                else if (what < 4)
                {
                    closeTables();
                    const { used, epoch } = /** @type {typeof scopes[0]} */ (scopes.pop());
                    if (scopes.length === 0)
                    {
                        Object.assign(plain, { used: 0, top: plain.size, sum: 0 });
                    }
                    else if (epoch === plain.epoch)
                    {
                        plain.used = used;
                    }
                }
                else
                {
                    const length = 1 + next(100);
                    const whole = length * 4 + ALIGN - 1 & -ALIGN;
                    const lasting = what === 4;
                    const at = (lasting ? lastingI32Table : i32Table)(length).byteOffset;
                    if (plain.used + whole > plain.top)
                    {
                        plain.sum += plain.used + plain.size - plain.top;
                        plain.epoch++;
                        plain.base = newest;
                        plain.size = ends - plain.base;
                        plain.used = 0;
                        plain.top = plain.size;
                    }
                    plain[lasting ? 'top' : 'used'] += lasting ? -whole : whole;
                    assert.equal(at, plain.base + (lasting ? plain.top : plain.used - whole),
                        `seed ${seed}, step ${step}`);
                    plain.most = Math.max(plain.most,
                        plain.sum + plain.used + plain.size - plain.top);
                }
                assert.equal(workspaceMost(), plain.most, `seed ${seed}, step ${step}: the most`);
            }
        }
        finally
        {
            while (scopes.pop())
            {
                closeTables();
            }
            releaseWorkspace();
        }
    }
});
