/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import {
    answerKeeper, createChannel, createMemory, grainsOf, openClient, openKeeper, reserveFlags,
    serveKeeperChannel,
} from '@bottlify/cellar';
import { createCacheModule } from './module.js';
import { openRunCache } from '../../process/run-cache.js';
import { liesIn } from '../../system/buffer-now.js';

test('a worker\'s bodies reach the keeper as the only copy for this run, to its disk and never '
    + 'named for the next', { timeout: 60_000 }, async()=>{
    // The graphics worker's texels: a body nothing can make again while the
    // run lasts, and nothing the next run can use.
    const keeper = await openKeeper({ budget: 1 << 20, segmentBytes: 1 << 20 });
    /** @type {any[]} */
    const asked = [];
    const channel = createChannel();
    const served = serveKeeperChannel(channel, answerKeeper({ keeper: {
        reserve: (name, length, flags, known, place)=>{
            asked.push(flags);
            return keeper.reserve(name, length, flags, known, place);
        },
        raise: name=>keeper.raise(name),
        drop: name=>keeper.drop(name),
        makeRoom: bytes=>keeper.makeRoom(bytes),
    } }));
    const worker = new Worker(`
        const { parentPort, workerData } = require('node:worker_threads');
        import(workerData.url).then(async({ channelSpace })=>{
            const space = channelSpace(workerData.joined, { channel: workerData.channel, prefix: 'texels/1/' });
            const granted = await space.ask('1', 64);
            space.put('1', new Uint8Array(64).fill(7));
            space.space.put('2', new Uint8Array(32).fill(8));
            parentPort.postMessage({ granted });
        });`, { eval: true, workerData: { url: new URL('./module.js', import.meta.url).href,
        channel, joined: { shared: keeper.shared } } });
    try
    {
        const said = await new Promise((resolve, reject)=>{
            worker.once('message', resolve);
            worker.once('error', reject);
        });
        assert.equal(/** @type {any} */ (said).granted, true);
        assert.ok(asked.length >= 2, 'room asked ahead, and for the body put outright');
        for (const flags of asked)
        {
            assert.equal(flags, reserveFlags({ onlyCopy: true, disk: 'run' }));
        }
    }
    finally
    {
        await worker.terminate();
        served.close();
        keeper.close();
    }
});

/**
 * The run's cache serving `channels` owners' channels, and what owners left
 * behind as they went.
 */
async function servedKeeper(channels = 1){
    /** @type {import('./module.js').OwnerTail[]} */
    const tails = [];
    const run = await openRunCache({ onTail: tail=>tails.push(tail) });
    const memories = Array.from({ length: channels }, ()=>run.serve('texels'));
    const joined = run.join();
    return { run, memories, tails, joined: { shared: joined.shared } };
}

/**
 * Runs `script` in a worker with `channelSpace` and what it is handed, and
 * answers the message it posts.
 *
 * @param {string} script  the body of an async function of
 *     ({ channelSpace, joined, channels, post })
 * @param {any} data
 */
async function inWorker(script, data){
    const worker = new Worker(`
        const { parentPort, workerData } = require('node:worker_threads');
        Promise.all([import(workerData.url), import(workerData.cellar)]).then(
            async([{ channelSpace }, { openMemory }])=>{
            const { joined, channels, memory } = workerData;
            const post = message=>parentPort.postMessage(message);
            try { await (async()=>{ ${script} })(); }
            catch (error) { post({ error: String(error && error.stack || error) }); }
        });`, { eval: true,
        workerData: { url: new URL('./module.js', import.meta.url).href,
            cellar: import.meta.resolve('@bottlify/cellar'), ...data } });
    try
    {
        const said = await new Promise((resolve, reject)=>{
            worker.once('message', resolve);
            worker.once('error', reject);
        });
        assert.equal(/** @type {any} */ (said).error, undefined);
        return /** @type {any} */ (said);
    }
    finally
    {
        await worker.terminate();
    }
}

test('two owners of one kind - two roots\' texels - the run serves names of their own, and their '
    + 'bodies under one key stay apart', { timeout: 60_000 }, async()=>{
    const run = await openRunCache();
    try
    {
        const served = [run.serve('texels'), run.serve('texels')];
        assert.notEqual(served[0].prefix, served[1].prefix);
        const joined = run.join();
        assert.equal(run.under('channels/').bodies, 2);
        assert.ok(liesIn(served[1].channel, joined.shared.memory));
        assert.notEqual(served[0].channel.byteOffset, served[1].channel.byteOffset);
        const said = await inWorker(`
            const a = channelSpace(joined, channels[0]);
            const b = channelSpace(joined, channels[1]);
            a.put('1', new Uint8Array(64).fill(1));
            b.put('1', new Uint8Array(64).fill(2));
            const read = space=>space.space.with('1', body=>body[0], { wait: true });
            post({ a: read(a), b: read(b) });`,
        { joined: { shared: joined.shared }, channels: served });
        assert.deepEqual([said.a, said.b], [1, 2], 'each owner reads what it put');
        assert.deepEqual(run.under(served[0].prefix),
            { bodies: 1, bytes: 64, hotBytes: 64, placedBytes: grainsOf(64) });
        assert.deepEqual(run.under(served[1].prefix),
            { bodies: 1, bytes: 64, hotBytes: 64, placedBytes: grainsOf(64) });
    }
    finally
    {
        run.close();
    }
});

/** Until the run serves no channel: each one's end let go of its owner. @param {any} run */
const unserved = async run=>{
    for (let turns = 0; turns < 200 && run.figures().served > 0; turns++)
    {
        await new Promise(resolve=>setTimeout(resolve, 5));
    }
    assert.equal(run.figures().served, 0);
};

test('a pinned channel is reusable after the client exits and returned on run close', async()=>{
    const run = await openRunCache({ budget: 1 << 20 });
    try
    {
        const first = run.serve('texels');
        const client = openClient(first.channel);
        client.close();
        await unserved(run);
        assert.equal(run.under('channels/').bodies, 0);
        const next = run.serve('scratch');
        assert.equal(next.channel.byteOffset, first.channel.byteOffset);
        client.close();
        assert.equal(openClient(next.channel).closed(), false);
        const done = run.close();
        assert.equal(run.close(), done);
        await done;
        assert.equal(run.under('channels/').bodies, 0);
        assert.throws(()=>run.serve('scratch'), /closed/);
    }
    finally
    {
        await run.close();
    }
});

test('a channel over budget leaves no server or hold', async()=>{
    const run = await openRunCache({ budget: 64 * 1024 });
    try
    {
        assert.throws(()=>run.serve('texels'), /no room/);
        assert.equal(run.figures().served, 0);
        assert.equal(run.under('channels/').bodies, 0);
    }
    finally
    {
        await run.close();
    }
});

test('an owner that goes lets go of every name it held, after the calls it sent before, and '
    + 'leaves no tail', { timeout: 60_000 }, async()=>{
    const { run, memories, tails, joined } = await servedKeeper(1);
    try
    {
        const said = await inWorker(`
            const space = channelSpace(joined, channels[0]);
            for (let n = 0; n < 6; n++)
            {
                space.put(String(n), new Uint8Array(100).fill(n));
            }
            // Let go of before it goes, the drops sent without waiting.
            space.space.drop('0');
            space.space.drop('1');
            const granted = await space.ask('7', 100);
            const held = space.held();
            const released = await space.close();
            post({ prefix: space.prefix, held, granted, released });`,
        { joined, channels: memories });
        assert.equal(said.held, 4);
        assert.deepEqual(said.released, { bodies: 5, bytes: 500, waiting: 0 },
            'the four it held and the room granted it, taken back with its writer gone');
        await unserved(run);
        assert.deepEqual(run.under(said.prefix),
            { bodies: 0, bytes: 0, hotBytes: 0, placedBytes: 0 }, 'nothing left');
        assert.deepEqual(tails, []);
    }
    finally
    {
        run.close();
    }
});

test('an owner that leaves bodies past what it held, or goes without letting go, leaves a tail '
    + 'that is counted, and nothing under its names', { timeout: 60_000 }, async()=>{
    {
        const { run, memories, tails, joined } = await servedKeeper(1);
        try
        {
            // A body under its names it never put: the keeper holds more than it says.
            assert.ok(run.reader.put(`${memories[0].prefix}stray`, new Uint8Array(10)));
            const said = await inWorker(`
                const space = channelSpace(joined, channels[0]);
                space.put('a', new Uint8Array(10));
                await space.close();
                post({ prefix: space.prefix });`, { joined, channels: memories });
            assert.deepEqual(tails,
                [{ prefix: said.prefix, bodies: 1, bytes: 20, held: 1, why: 'unknown' }]);
        }
        finally
        {
            run.close();
        }
    }
    {
        const { run, memories, tails, joined } = await servedKeeper(1);
        try
        {
            // Its end opened with its thread's identity in the run's memory.
            const memory = await createMemory({ memory: { hot: 4 << 20 } });
            const said = await inWorker(`
                const here = openMemory(memory);
                const space = channelSpace(joined, channels[0], { identity: here.identity });
                space.put('a', new Uint8Array(10));
                space.put('b', new Uint8Array(20));
                post({ prefix: space.prefix, id: here.identity.id });`,
            { joined, channels: memories, memory: memory.memory });
            // Its worker gone with its names out: said gone, its end is taken over and closed.
            memory.identities.gone(said.id);
            openClient(memories[0].channel, { identity: memory.identity }).close();
            await unserved(run);
            assert.deepEqual(tails,
                [{ prefix: said.prefix, bodies: 2, bytes: 30, held: 0, why: 'unreleased' }]);
            assert.deepEqual(run.under(said.prefix),
                { bodies: 0, bytes: 0, hotBytes: 0, placedBytes: 0 });
        }
        finally
        {
            run.close();
        }
    }
    {
        // The run going closes every channel: what owners held then is no tail.
        const { run, memories, tails, joined } = await servedKeeper(1);
        await inWorker(`
            const space = channelSpace(joined, channels[0]);
            space.put('a', new Uint8Array(10));
            post({});`, { joined, channels: memories });
        run.close();
        await new Promise(resolve=>setTimeout(resolve, 20));
        assert.deepEqual(tails, []);
    }
});

test('an owner on the keeper\'s own thread - an in-thread root\'s texels - is numbered by the run, '
    + 'reads and writes through the thread\'s reader, and lets go of every name it held',
{ timeout: 60_000 }, async()=>{
    /** @type {import('./module.js').OwnerTail[]} */
    const tails = [];
    const run = await openRunCache({ onTail: tail=>tails.push(tail) });
    try
    {
        const api = await createCacheModule().create({ reader: run.reader, join: run.join,
            serve: run.serve, own: run.own });
        const worker = run.serve('texels');
        const owned = /** @type {NonNullable<ReturnType<typeof api.owner>>} */ (api.owner('texels'));
        assert.ok(owned, 'a run that serves names gives one');
        assert.notEqual(owned.prefix, worker.prefix, 'apart from a worker\'s root of the run');
        assert.equal(await owned.ask('1', 8192), true, 'granted at once');
        assert.equal(owned.put('1', new Uint8Array(8192).fill(3)), true);
        assert.equal(owned.put('2', new Uint8Array(8192).fill(4)), true);
        owned.space.drop('2');
        assert.equal(owned.space.with('1', body=>body[8191], { wait: true }), 3, 'read in place');
        assert.equal(owned.held(), 1);
        assert.equal(run.under(owned.prefix).bodies, 1);
        assert.deepEqual(await owned.close(), { bodies: 1, bytes: 8192, waiting: 0 });
        assert.equal(await owned.ask('3', 8192), false, 'nothing granted once it went');
        assert.equal(owned.put('3', new Uint8Array(8192)), false);
        assert.equal(run.under(owned.prefix).bodies, 0, 'nothing left under its names');
        assert.deepEqual(tails, []);
        // A reader the run numbers no owners for (a test's) numbers them itself.
        const alone = await createCacheModule().create({ reader: run.reader });
        const first = alone.owner('texels');
        assert.match(first?.prefix ?? '', /^texels\/\d+\/$/);
        assert.notEqual(alone.owner('texels')?.prefix, first?.prefix, 'two owners, two prefixes');
    }
    finally
    {
        run.close();
    }
});

test('memory an owner in a worker holds is the run\'s cache, written there and read in place on '
    + 'the keeper\'s thread, counted under the owner and in the budget, and taken back when it '
    + 'goes', { timeout: 60_000 }, async()=>{
    /** @type {import('./module.js').OwnerTail[]} */
    const tails = [];
    const run = await openRunCache({ onTail: tail=>tails.push(tail) });
    const served = run.serve('resources');
    const joined = run.join();
    const worker = new Worker(`
        const { parentPort, workerData } = require('node:worker_threads');
        import(workerData.url).then(async({ channelSpace })=>{
            const owner = channelSpace(workerData.joined, workerData.served);
            const next = ()=>new Promise(resolve=>parentPort.once('message', resolve));
            const a = owner.space.hold('a', 100_000);
            const b = owner.space.hold('b', 5000);
            a.bytes.fill(7);
            b.bytes.fill(8);
            parentPort.postMessage({ a: a.bytes, b: b.bytes, holding: owner.holding() });
            await next();
            // What the keeper's thread wrote, read here in place.
            const seen = [a.bytes[0], a.bytes[99_999]];
            b.release();
            b.release();
            parentPort.postMessage({ seen, holding: owner.holding() });
            await next();
            const released = await owner.close();
            parentPort.postMessage({ released, after: owner.space.hold('c', 10) });
        });`, { eval: true, workerData: { url: new URL('./module.js', import.meta.url).href,
        served, joined: { shared: joined.shared } } });
    const next = ()=>/** @type {Promise<any>} */ (new Promise((resolve, reject)=>{
        worker.once('message', resolve);
        worker.once('error', reject);
    }));
    try
    {
        const first = await next();
        assert.ok(first.a.buffer instanceof SharedArrayBuffer, 'the cache\'s own memory');
        assert.equal(first.a.length, 100_000);
        assert.ok(first.a.every((/** @type {number} */ byte)=>byte === 7), 'read in place here');
        assert.ok(first.b.every((/** @type {number} */ byte)=>byte === 8));
        assert.deepEqual(first.holding, { holds: 2, bytes: 105_000 });
        assert.deepEqual(run.under(served.prefix),
            { bodies: 2, bytes: 105_000, hotBytes: 105_000,
                placedBytes: grainsOf(100_000) + grainsOf(5000) },
            'counted under the owner, as the cache places them in the budget');
        assert.ok(run.figures().placedBytes >= grainsOf(100_000) + grainsOf(5000),
            'in the cache\'s budget');
        first.a[0] = 1;
        first.a[99_999] = 2;
        worker.postMessage('read');
        const second = await next();
        assert.deepEqual(second.seen, [1, 2], 'the worker reads what this thread wrote');
        assert.deepEqual(second.holding, { holds: 1, bytes: 100_000 });
        assert.deepEqual(run.under(served.prefix),
            { bodies: 1, bytes: 100_000, hotBytes: 100_000, placedBytes: grainsOf(100_000) },
            'one let go of, its room the keeper\'s');
        worker.postMessage('go');
        const third = await next();
        assert.deepEqual(third.released, { bodies: 1, bytes: 100_000, waiting: 0 },
            'what it still held taken back as it went, nothing left waiting');
        assert.equal(third.after, null, 'nothing held once it went');
        assert.deepEqual(run.under(served.prefix),
            { bodies: 0, bytes: 0, hotBytes: 0, placedBytes: 0 }, 'no tail under its names');
        assert.deepEqual(tails, []);
    }
    finally
    {
        await worker.terminate();
        run.close();
    }
});

test('memory an owner on the keeper\'s own thread holds goes through its reader, under the same '
    + 'contract', { timeout: 60_000 }, async()=>{
    /** @type {import('./module.js').OwnerTail[]} */
    const tails = [];
    const run = await openRunCache({ onTail: tail=>tails.push(tail) });
    try
    {
        const api = await createCacheModule().create({ reader: run.reader, join: run.join,
            serve: run.serve, own: run.own });
        const owned = /** @type {NonNullable<ReturnType<typeof api.owner>>} */ (
            api.owner('resources'));
        const held = owned.space.hold?.('a', 10_000) ?? null;
        assert.ok(held && held.bytes.buffer instanceof SharedArrayBuffer);
        held.bytes.fill(3);
        assert.deepEqual(owned.holding(), { holds: 1, bytes: 10_000 });
        assert.equal(run.under(owned.prefix).hotBytes, 10_000);
        owned.space.hold?.('b', 20_000);
        held.release();
        assert.deepEqual(owned.holding(), { holds: 1, bytes: 20_000 });
        assert.deepEqual(await owned.close(), { bodies: 1, bytes: 20_000, waiting: 0 });
        assert.equal(owned.space.hold?.('c', 10), null, 'nothing held once it went');
        assert.equal(run.under(owned.prefix).bodies, 0);
        assert.deepEqual(tails, []);
    }
    finally
    {
        run.close();
    }
});

test('after a request that came alone no next one is looked for on the keeper\'s thread; after'
    + ' one of a burst, as a level loads, one is', { timeout: 60_000 }, async t=>{
    const { run, memories, joined } = await servedKeeper(2);
    try
    {
        // The keeper's clock is the test's: how far apart requests come is not the machine's.
        let now = 1000;
        let step = 0;
        t.mock.method(performance, 'now', ()=>now += step);
        const holds = (/** @type {number} */ count)=>inWorker(`
            const { space } = channelSpace(joined, channels[0]);
            const got = [];
            for (let n = 0; n < ${count}; n++)
            {
                const held = space.hold('one', 5000 + n);
                got.push(held.bytes.length);
                held.release();
            }
            post(got);`, { joined, channels: [memories.pop()] });
        // Each reading of the clock 3 ms on: no two requests within a burst's 2.
        step = 3;
        assert.equal((await holds(50)).length, 50);
        const alone = run.figures().asked;
        assert.ok(alone.byKind.reserve.count >= 50);
        assert.deepEqual([alone.lingered.count, alone.lingered.paid], [0, 0]);
        // And a hundredth of one: they follow closely. How many a look finds is the machine's,
        // as those there already are answered with no look; the last is looked for in vain.
        step = 0.01;
        assert.equal((await holds(500)).length, 500);
        assert.ok(run.figures().asked.lingered.count >= 1, 'looked for');
    }
    finally
    {
        t.mock.restoreAll();
        await run.close();
    }
});

test('a worker owner\'s scratches and holds are held under its names, one past a segment too, '
    + 'and nothing is left when it goes', { timeout: 60_000 }, async()=>{
    /** @type {import('./module.js').OwnerTail[]} */
    const tails = [];
    const run = await openRunCache({ onTail: tail=>tails.push(tail) });
    const served = run.serve('resources');
    const joined = run.join();
    try
    {
        const said = await inWorker(`
            const { createScratches } = await import(workerData.scratch);
            const owner = channelSpace(joined, workerData.served);
            const rooms = createScratches(owner.space.hold);
            const blit = rooms.scratch('blit');
            blit.bytes(1000).fill(1);
            const grown = blit.bytes(300_000);
            const resource = rooms.hold('resource', 50_000);
            // Past a segment of the cache: a segment of its own, which the
            // worker heard of before it asked.
            const large = rooms.hold('large', 20 << 20);
            const during = { figures: rooms.figures(), holding: owner.holding(),
                shared: [grown.buffer instanceof SharedArrayBuffer,
                    resource.bytes.buffer instanceof SharedArrayBuffer,
                    large.bytes.buffer instanceof SharedArrayBuffer],
                zero: resource.bytes.every(byte=>byte === 0) };
            rooms.releaseAll();
            post({ during, after: owner.holding(), released: await owner.close() });`,
        { joined: { shared: joined.shared }, served,
            scratch: new URL('./scratch.js', import.meta.url).href });
        assert.deepEqual(said.during.shared, [true, true, true]);
        assert.equal(said.during.zero, true);
        // Each room is all the cache places for it.
        const heldBytes = grainsOf(300_000) + grainsOf(50_000) + grainsOf(20 << 20);
        assert.deepEqual(said.during.figures, { scratches: 1, holds: 2, held: 3, heldBytes,
            grows: 2, refused: 0, byName: Object.fromEntries(
                Object.entries({ blit: 300_000, resource: 50_000, large: 20 << 20 })
                    .map(([name, length])=>[name, { held: 1, bytes: grainsOf(length),
                        most: grainsOf(length) }])),
            spare: { rooms: 1, bytes: 1024, asked: { blit: 2, resource: 1, large: 1 },
                taken: { blit: 2, resource: 1, large: 1 } } });
        assert.deepEqual(said.during.holding, { holds: 4, bytes: heldBytes + 1024 },
            'the owner counts what its scratches hold, and the room the first outgrew, a spare');
        assert.deepEqual(said.after, { holds: 0, bytes: 0 });
        assert.deepEqual(said.released, { bodies: 0, bytes: 0, waiting: 0 });
        assert.deepEqual(run.under(served.prefix),
            { bodies: 0, bytes: 0, hotBytes: 0, placedBytes: 0 });
        assert.deepEqual(tails, []);
    }
    finally
    {
        run.close();
    }
});
