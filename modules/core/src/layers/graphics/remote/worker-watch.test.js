/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { sharedNow } from './channel.js';
import { STASH_BYTES, createLender } from './lending.js';
import { lendingOver } from './lending.fixture.js';
import { bytesPerCall } from '../../../../../../tools/fixtures/allocation.mjs';
import { WATCH_BYTES, watchDevice, watchPlayed, watchWaits } from './worker-watch.js';

/** Both sides over one place and one clock, which reads are counted of. */
const sides = ()=>{
    const memory = new SharedArrayBuffer(WATCH_BYTES);
    const clock = { at: 1000, reads: 0 };
    return { clock, waits: watchWaits(memory, 0, ()=>clock.at), played: watchPlayed(memory, 0, ()=>{
        clock.reads++;
        return clock.at;
    }) };
};

test('nobody waiting, a call reads no clock and writes nothing down', ()=>{
    const { clock, waits, played } = sides();
    for (let call = 0; call < 100; call++)
    {
        played.did('commands');
    }
    assert.equal(clock.reads, 0);
    const wait = waits.began();
    clock.at += 50;
    waits.ended(wait, 1000, 'room in the stash', 8, {});
    assert.deepEqual(waits.figures().longest[0].worker, []);
});

test('a call told while somebody waits makes nothing', async()=>{
    const memory = new SharedArrayBuffer(WATCH_BYTES);
    // A clock of its own, whose time no variable keeps either.
    const at = Float64Array.of(1000.25);
    const played = watchPlayed(memory, 0, ()=>at[0] += 0.125);
    watchWaits(memory, 0, ()=>at[0]).began();
    const made = await bytesPerCall(()=>played.did('commands'));
    assert.ok(made < 2, `${made} bytes a call`);
});

test('a long wait keeps what the played side did in it, its short calls counted', ()=>{
    const { clock, waits, played } = sides();
    clock.at = 990;
    const wait = waits.began();
    const since = clock.at;
    clock.at += 30;
    played.did('commands');
    for (let call = 0; call < 5; call++)
    {
        clock.at += 0.2;
        played.did('SetTexture');
    }
    clock.at += 400;
    played.did('createRenderPipeline');
    clock.at += 7;
    played.did('commands', 'no reading, bytes still read by ');
    waits.ended(wait, since, 'room in the stash', 4096, { texels: 100, vertices: 50 });
    assert.deepEqual(waits.figures(), { overMs: 20, long: 1, longest: [{ for: 'room in the stash',
        ms: 438, bytes: 4096, stashed: 150, stash: { texels: 100, vertices: 50 },
        spent: { played: 401, idle: 0, held: 7, untold: 30 }, worker: [
            { did: 'commands, under way as the wait began', ms: 30, short: 0 },
            { did: 'createRenderPipeline', ms: 400, short: 5 },
            { did: 'no reading, bytes still read by commands', ms: 7, short: 0 }] }] });
});

test('a wait made of short stretches alone says how long the played side was idle', ()=>{
    const { clock, waits, played } = sides();
    const since = clock.at;
    const wait = waits.began();
    played.did('commands');
    for (let call = 0; call < 50; call++)
    {
        clock.at += 0.6;
        played.did('commands');
        clock.at += 0.2;
        played.did('', 'nothing to read');
    }
    clock.at += 5;
    waits.ended(wait, since, 'room in the stash', 4096, {});
    const [first] = waits.figures().longest;
    assert.deepEqual(first.spent, { played: 30, idle: 10, held: 0, untold: 5 });
    // The next wait's are its own.
    const later = clock.at;
    const next = waits.began();
    clock.at += 25;
    waits.ended(next, later, 'room in the stash', 4096, {});
    assert.deepEqual(waits.figures().longest[1].spent,
        { played: 0, idle: 0, held: 0, untold: 25 });
});

test('the ten longest are kept, short waits not, and what is past the place\'s room is said', ()=>{
    const { clock, waits, played } = sides();
    for (const ms of [5, 19, ...Array.from({ length: 14 }, (_, k)=>100 + k), 25])
    {
        const since = clock.at;
        const wait = waits.began();
        for (let call = 0; call < (ms === 113 ? 70 : 0); call++)
        {
            clock.at += 1;
            played.did('a name longer than its room is cut where the room ends, no byte after it');
        }
        clock.at = since + ms;
        waits.ended(wait, since, 'x', 0, {});
    }
    const { long, longest } = waits.figures();
    assert.equal(long, 15);
    assert.deepEqual(longest.map(({ ms })=>ms),
        Array.from({ length: 10 }, (_, k)=>113 - k));
    assert.deepEqual(longest[0].worker[0], { did: '(6 stretches before, not kept)', ms: -1,
        short: 0 });
    assert.equal(longest[0].worker.length, 65);
    assert.equal(longest[0].worker[1].did.length, 56);
});

test('a device\'s calls that may hold the thread are told, made as they were asked',
    ()=>{
        /** @type {any[]} */
        const made = [];
        const answers = (/** @type {string} */ name)=>/** @this {any} */ function(
            /** @type {any[]} */ ...args)
        {
            made.push([name, this === device || this === device.queue, ...args]);
            return name;
        };
        /** @type {any} */
        const device = { createTexture: answers('createTexture'), destroy: ()=>{},
            queue: { writeBuffer: answers('writeBuffer'), submit: answers('submit') } };
        /** @type {string[]} */
        const told = [];
        const own = [device.createTexture, device.queue.submit];
        const letGo = watchDevice(device, name=>told.push(name), ()=>'commands');
        assert.equal(device.createTexture({ size: 1 }), 'createTexture');
        assert.equal(device.queue.writeBuffer(1, 2, 3, 4, 5), 'writeBuffer');
        device.queue.writeBuffer(1, 2, 3);
        device.queue.submit([7]);
        assert.deepEqual(made, [['createTexture', true, { size: 1 }],
            ['writeBuffer', true, 1, 2, 3, 4, 5], ['writeBuffer', true, 1, 2, 3],
            ['submit', true, [7]]]);
        assert.deepEqual(told, ['commands', 'createTexture', 'commands', 'writeBuffer', 'commands',
            'writeBuffer', 'commands', 'submit']);
        letGo();
        assert.deepEqual([device.createTexture, device.queue.submit], own, 'nothing left on it');
    });

test('a claim that waits for room in the stash says which call the other thread was in', async()=>{
    const { run, ram, lending } = await lendingOver(40 << 20);
    const lender = createLender({ lending, identity: run.identity, ramAt: ram.byteOffset,
        ramBytes: ram.length, clock: sharedNow, lost: detail=>assert.fail(detail),
        beforeWait: ()=>thread.postMessage(big) });
    const thread = new Worker(`
        const { parentPort, workerData } = require('node:worker_threads');
        const asleep = ms=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
        Promise.all(workerData.modules.map(module=>import(module)))
            .then(([{ createBorrower }, { watchPlayed }, { sharedNow }, { openMemory }])=>{
            const { lending } = workerData;
            const borrower = createBorrower(lending, address=>address, openMemory(lending.memory));
            const watch = watchPlayed(lending.memory, lending.watch, sharedNow);
            parentPort.once('message', big=>{
                asleep(30);
                watch.did('commands');
                asleep(80);
                watch.did('createShaderModule');
                borrower.lends.borrow(big, ()=>{});
            });
            parentPort.postMessage('ready');
        });
    `, { eval: true, workerData: { lending, modules: [
        ...['./lending.js', './worker-watch.js', './channel.js'].map(file=>
            new URL(file, import.meta.url).href), import.meta.resolve('@bottlify/cellar')] } });
    await new Promise(ready=>thread.once('message', ready));
    // Half the stash the copy of a lend claimed and not read, a quarter one's made ahead.
    lender.lend(0, STASH_BYTES / 2, 'vertices');
    lender.claim(0, 1);
    lender.lend(STASH_BYTES / 2, STASH_BYTES / 4, 'level', true);
    const big = lender.lend(16 << 20, 20 << 20, 'texels');
    lender.claim(16 << 20, 4096);
    const { long, longest: [wait] } = lender.diagnostics().longWaits;
    assert.equal(long, 1);
    assert.ok(wait.ms >= 100, `${wait.ms} ms`);
    assert.deepEqual([wait.for, wait.bytes, wait.stash], ['room in the stash', 4096,
        { vertices: STASH_BYTES / 2, 'held for a copy not made': STASH_BYTES / 4 }]);
    assert.deepEqual(wait.worker.map((/** @type {{ did: string }} */ one)=>one.did),
        ['commands, under way as the wait began', 'createShaderModule']);
    assert.ok(wait.worker[1].ms >= 79, `${wait.worker[1].ms} ms`);
    await thread.terminate();
});
