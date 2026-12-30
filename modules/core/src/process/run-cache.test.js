/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import assert from 'node:assert/strict';
import {
    createLinkMemory, createMemory, createReader, frameAt, framesBytes, mapFrame, openFrames,
    openQuiet, quietBytes, deadlineOf, grainsOf, linkCarrier, openAccount,
    openKeeper, openKeeperClient, openLink, reserveFlags,
} from '@bottlify/cellar';
import { createDoorbell, openClient, openDoorbell } from '@bottlify/cellar';
import { PLACE_WORDS, waitFor } from '@bottlify/cellar/advanced';
import { fullOfFrames } from './full-of-frames.fixture.js';
import { CACHE_CALLS, openRunCache, placedPeak } from './run-cache.js';
import { createCacheModule } from '../layers/cache/module.js';
import { testAccount } from '../layers/cpu/testing.fixture.js';
import { buffersListed, watchBuffers } from '../system/buffers.js';
import { bytesPerCall } from '../../../../tools/fixtures/allocation.mjs';

/**
 * The remote keeper a process in a worker of its own calls (`across`), both
 * sides of its link on this thread: a call is answered in place.
 *
 * @param {import('./run-cache.js').RunCache} run @param {ReturnType<import('./run-cache.js').RunCache['across']>} [across]
 */
const acrossOf = (run, across = run.across())=>{
    const { a, b } = createLinkMemory({ capacity: 1 << 16, ...CACHE_CALLS });
    openLink(a, across.handlers, { words: across.words });
    return openKeeperClient(linkCarrier(openLink(b)));
};

/** A reader over what `join` handed a thread. */
const joinedReader = (/** @type {{ join: () => any }} */ run)=>createReader({
    shared: run.join().shared,
    keeper: { ownThread: false, reserve: ()=>false, raise: ()=>false, raiseLater: ()=>{},
        drop: ()=>{} } });

/** Enough names that the keeper's index makes its table larger. */
const NAMES = 3000;

test('a thread joined after the index grew finds every name, the ones put before and after',
    async()=>{
        const run = await openRunCache({ budget: 64 << 20 });
        try
        {
            for (let n = 0; n < NAMES; n++)
            {
                assert.ok(run.reader.put(`n/${n}`, new Uint8Array([n & 0xff])));
            }
            const late = joinedReader(run);
            run.reader.put('n/after', new Uint8Array([7]));
            for (const n of [0, NAMES >> 1, NAMES - 1])
            {
                assert.equal(late.with(`n/${n}`, (/** @type {Uint8Array} */ body)=>body[0]), n & 0xff,
                    `name ${n}`);
            }
            assert.equal(late.with('n/after', (/** @type {Uint8Array} */ body)=>body[0]), 7);
        }
        finally
        {
            run.close();
        }
    });

test('an owner\'s channel closed by its client is written by nobody once its room is let go of',
    async()=>{
        const memory = await createMemory({ memory: { hot: 64 << 20, limit: 128 << 20 },
            threads: 8 });
        const run = await openRunCache({ memory: memory.arena, pages: memory.pages });
        const bell = openDoorbell(createDoorbell({ memory: memory.memory,
            at: memory.place(64) }));
        const { at, length } = run.across().handlers.cache.serve('scratch');
        openClient(new Uint8Array(memory.memory.buffer, at, length)).close();
        while (run.figures().served > 0)
        {
            await new Promise(resolve=>setTimeout(resolve, 1));
        }
        assert.deepEqual(run.figures().onHomes, [], 'no program has homes yet');
        const room = new Uint8Array(memory.memory.buffer, at, 256);
        const was = room.slice();
        /** @type {Set<number>} */
        const written = new Set();
        const real = Atomics.wait;
        // Looked at as this thread goes to sleep: it said there where it sleeps.
        Atomics.wait = /** @type {any} */ ((/** @type {[any, number, any, number?]} */ ...args)=>{
            room.forEach((byte, k)=>byte !== was[k] && written.add(k));
            return real(...args);
        });
        try
        {
            bell.wait(bell.seen(), 20, 0);
        }
        finally
        {
            Atomics.wait = real;
            run.close();
            memory.close();
        }
        assert.deepEqual([...written], []);
    });

test('the figures weigh each space on its own: its bodies, those in memory, the blocks they take',
    async()=>{
        const run = await openRunCache({ budget: 64 << 20 });
        try
        {
            assert.ok(run.reader.put('reads/a', new Uint8Array(256)));
            assert.ok(run.reader.put('reads/b', new Uint8Array(4096)));
            // Through the handlers a process in a worker of its own calls.
            assert.ok(acrossOf(run).keeper.reserve('translations/m', 5000, 0,
                new Int32Array(PLACE_WORDS)));
            const standing = {
                reads: { bodies: 2, bytes: 4352, hotBytes: 4352,
                    placedBytes: grainsOf(256) + grainsOf(4096) },
                translations: { bodies: 1, bytes: 5000, hotBytes: 5000,
                    placedBytes: grainsOf(5000) },
            };
            const figures = run.figures();
            assert.deepEqual(figures.spaces, standing);
            assert.deepEqual(figures.spacesPeak, standing, 'the most placed is now');
            const { reads } = run.heldFor();
            assert.deepEqual([reads.bodies, reads.kept, reads.byAge[0]],
                [2, 0, standing.reads.placedBytes], 'read just now, all of it');
            assert.equal(figures.roundingBytesPeak,
                grainsOf(256) + grainsOf(4096) + grainsOf(5000) - 4352 - 5000);
            // Let go of: the spaces are empty now, the peak keeps them as they stood.
            run.reader.drop('reads/a');
            run.reader.drop('reads/b');
            const after = run.figures();
            assert.equal(after.spaces.reads.placedBytes, 0);
            assert.deepEqual(after.spacesPeak, standing);
        }
        finally
        {
            run.close();
        }
    });

test('with a run\'s folder, a body that is the only copy for the run goes to its disk for room '
    + 'and comes back; one that can be made again goes away, and nothing stays past the run',
async()=>{
    const { fakeOpfs } = await import('../layers/filesystem/internal/opfs.fixture.js');
    const { openRunFolder } = await import('../layers/filesystem/internal/run-folder.js');
    const { cacheSpace } = await import('../layers/cache/module.js');
    const opfs = fakeOpfs();
    const runFolder = await openRunFolder({ root: opfs.root });
    assert.ok(runFolder);
    // One segment: what is put past it makes room by the least recently used.
    const run = await openRunCache({ budget: 16 << 20, runFolder });
    // The keeper's first pack opens behind a promise, as every file on OPFS.
    await new Promise(resolve=>setTimeout(resolve, 0));
    const MIB = 1 << 20;
    // Bodies of a quarter of it, four to the segment.
    const texels = new Uint8Array(4 * MIB).map((_, i)=>i * 7);
    assert.ok(run.reader.put('texels/1', texels, reserveFlags({ onlyCopy: true, disk: 'run' })));
    const reads = cacheSpace(run.reader, 'reads');
    for (const key of ['a', 'b', 'c'])
    {
        assert.ok(reads.put(key, new Uint8Array(4 * MIB)));
    }
    assert.ok(reads.put('d', new Uint8Array(4 * MIB)), 'room made');
    assert.ok(reads.put('e', new Uint8Array(4 * MIB)), 'and again');
    const figures = run.figures();
    assert.equal(figures.written, 1, 'the texels written, the reads not');
    assert.ok(figures.gone >= 1, 'a read that can be made again went away');
    assert.equal(run.reader.look('texels/1'), 'cold');
    assert.equal(run.reader.with('texels/1', (/** @type {Uint8Array} */ body)=>
        body.every((byte, i)=>byte === texels[i]), { wait: true }), true, 'back as it was');
    const { spacesBack, spacesWritten, ...held } = run.figures();
    assert.deepEqual([spacesWritten.texels?.times, spacesWritten.texels?.bytes,
        spacesWritten.texels?.unread, spacesWritten.reads?.times], [1, 4 * MIB, 0, 0]);
    assert.equal(held.freeInsideBytes + held.freeEndBytes + held.holeBytes,
        held.segmentBytes - held.placedBytes, 'the free room is all told');
    assert.ok(held.memoryBytes >= held.segmentBytes);
    assert.deepEqual([spacesBack.texels?.times, spacesBack.texels?.first,
        spacesBack.texels?.bytes, spacesBack.reads?.times], [1, 1, 4 * MIB, 0]);
    const [name] = opfs.names('bottlify-runs');
    assert.ok(opfs.names(`bottlify-runs/${name}/cache`).some(file=>file.startsWith('pack')));
    run.close();
    await new Promise(resolve=>setTimeout(resolve, 0));
    assert.deepEqual(opfs.names('bottlify-runs'), [], 'the run\'s folder goes with it');
});

test('a run\'s folder whose cache does not open is said, and its figures say why', async()=>{
    /** @type {string[]} */
    const lost = [];
    let released = 0;
    const runFolder = {
        folder: { getDirectoryHandle: async()=>{
            throw new DOMException('the origin refused it', 'SecurityError');
        } },
        use: ()=>()=>{
            released++;
        },
    };
    const run = await openRunCache({ budget: 16 << 20, runFolder,
        onLoss: detail=>lost.push(detail) });
    try
    {
        assert.equal(lost.length, 1);
        assert.match(lost[0], /the origin refused it/);
        assert.equal(run.figures().diskLost, 'the origin refused it');
        assert.equal(released, 1, 'the folder let go of at once: nothing of the cache is in it');
    }
    finally
    {
        run.close();
    }
    assert.equal(released, 1, 'and not again with the run');
});

test('a run with no folder has no disk and nothing to say of it', async()=>{
    const run = await openRunCache({ budget: 16 << 20, onLoss: ()=>assert.fail('said') });
    assert.equal(run.figures().diskLost, null);
    run.close();
});

test('the run\'s figures carry its budget and the most it held at once, after bodies went',
    async()=>{
        const MIB = 1 << 20;
        const run = await openRunCache({ budget: 48 * MIB });
        try
        {
            const before = run.figures();
            assert.equal(before.budget, 48 * MIB);
            assert.equal(before.placedBytesPeak, 0, 'nothing placed yet');
            for (const name of ['a', 'b', 'c'])
            {
                assert.ok(run.reader.put(name, new Uint8Array(10 * MIB)));
            }
            const full = run.figures();
            assert.ok(full.placedBytes >= 30 * MIB, `placed ${full.placedBytes}`);
            assert.equal(full.segmentBytesPeak, full.segmentBytes, 'segments counted as made');
            for (const name of ['a', 'b', 'c'])
            {
                run.reader.drop(name);
            }
            const after = run.figures();
            assert.ok(after.placedBytes < full.placedBytes, `placed after ${after.placedBytes}`);
            assert.equal(after.placedBytesPeak, full.placedBytes, 'the most placed stays');
            assert.ok(after.segmentBytesPeak >= full.segmentBytes);
        }
        finally
        {
            run.close();
        }
    });

/**
 * A process in a worker of its own, as `process.worker.js` makes its cache:
 * a reader and owner names across its link. It holds a scratch, a hold, an
 * in-thread root's texels and a graphics root's channel (here, in its own
 * thread, as a worker of the process's would), says what it holds, and on
 * the word lets go of all of it as a process that goes does.
 */
const PROCESS = `
    const { workerData, parentPort } = require('node:worker_threads');
    const next = ()=>new Promise(resolve=>parentPort.once('message', resolve));
    const seenThrough = (view, buffer)=>{
        const other = new Uint8Array(buffer, view.byteOffset, view.byteLength);
        const last = view.length - 1;
        const was = view[last];
        view[last] = was ^ 0xff;
        const seen = other[last] === (was ^ 0xff);
        view[last] = was;
        return seen;
    };
    Promise.all([import(workerData.link), import(workerData.runCache), import(workerData.cache)])
        .then(async([{ openLink }, { remoteCache }, { createCacheModule, channelSpace }])=>{
            const link = openLink(workerData.end, {});
            link.serve();
            const owners = remoteCache(workerData.joined, link);
            const module = createCacheModule();
            const api = await module.create({ reader: owners.reader, own: owners.own,
                serve: owners.serve });
            const room = api.scratch('blit').bytes(100_000).fill(5);
            const resource = api.hold('resource', 50_000);
            resource.bytes.fill(6);
            const texels = api.owner('texels');
            const put = texels.put('a', new Uint8Array(8192).fill(7));
            const served = api.serve('texels');
            const root = channelSpace(workerData.joined, served);
            const granted = await root.ask('b', 4096);
            root.put('b', new Uint8Array(4096).fill(8));
            parentPort.postMessage({ type: 'held', room, resource: resource.bytes, put, granted,
                // A memory has several buffers: the same bytes are what tells it.
                inCache: seenThrough(served.channel, workerData.joined.shared.memory.buffer),
                texels: texels.prefix, root: served.prefix });
            const { word, busy } = workerData;
            await next();
            Atomics.store(word, 0, await root.ask('c', 4096) ? 1 : 2);
            Atomics.notify(word, 0);
            await next();
            Atomics.store(busy, 0, await root.ask('d', 4096) ? 1 : 2);
            await next();
            const released = { texels: await texels.close(), root: await root.close() };
            await module.dispose();
            parentPort.postMessage({ type: 'gone', released });
        });`;

test('a process in a worker of its own is served names of its own: its scratches, holds and '
    + 'roots are the run\'s, counted under each owner, read in place, and gone with it, no tail',
{ timeout: 60_000 }, async()=>{
    /** @type {import('../layers/cache/module.js').OwnerTail[]} */
    const tails = [];
    const run = await openRunCache({ onTail: tail=>tails.push(tail) });
    const across = run.across();
    const { a, b } = createLinkMemory(CACHE_CALLS);
    const system = openLink(a, across.handlers, { words: across.words });
    const serving = system.serve();
    const joined = run.join();
    // Two words the thread says its answers in, handed to it as it is made.
    const word = new Int32Array(new SharedArrayBuffer(8));
    const busy = new Int32Array(new SharedArrayBuffer(8));
    const worker = new Worker(PROCESS, { eval: true, workerData: { word, busy,
        link: import.meta.resolve('@bottlify/cellar'),
        runCache: new URL('./run-cache.js', import.meta.url).href,
        cache: new URL('../layers/cache/module.js', import.meta.url).href,
        end: b, joined: { shared: joined.shared } } });
    /** @type {any[]} */
    const said = [];
    /** @type {(() => void) | null} */
    let heard = null;
    worker.on('message', message=>{
        said.push(message);
        heard?.();
    });
    const nextSaid = async()=>{
        while (said.length === 0)
        {
            await new Promise((resolve, reject)=>{
                heard = ()=>resolve(undefined);
                worker.once('error', reject);
            });
        }
        return said.shift();
    };
    try
    {
        const held = await nextSaid();
        assert.equal(held.type, 'held');
        assert.equal(held.inCache, true, 'the channel lives in the shared run memory');
        assert.equal(held.put, true);
        assert.equal(held.granted, true);
        assert.ok(held.room.buffer instanceof SharedArrayBuffer, 'the scratch is the cache\'s');
        assert.ok(held.resource.buffer instanceof SharedArrayBuffer, 'so is the hold');
        assert.ok(held.room.every((/** @type {number} */ byte)=>byte === 5), 'read in place here');
        assert.ok(held.resource.every((/** @type {number} */ byte)=>byte === 6));
        const out = run.figures().ownersOut;
        assert.deepEqual(Object.keys(out), ['scratch/1/', held.texels],
            'its scratches and its in-thread root, numbered by the run');
        // Each room is all the cache places for its length.
        const rooms = grainsOf(100_000) + grainsOf(50_000);
        assert.deepEqual(out['scratch/1/'], { bodies: 2, bytes: rooms, hotBytes: rooms,
            placedBytes: rooms }, 'the scratch and the hold, each placed in the budget');
        assert.equal(out[held.texels].bodies, 1);
        assert.equal(run.reader.with(`${held.texels}a`, body=>body[8191], { wait: true }), 7,
            'its root\'s texels read in place on the keeper\'s thread');
        assert.notEqual(held.root, held.texels);
        assert.equal(run.under(held.root).bodies, 1, 'the root its channel serves holds there');
        assert.equal(run.figures().served, 1);
        // This thread blocked on the worker while the worker asks the keeper: the keeper's
        // thread answers it from inside the wait, or both wait out the deadline.
        worker.postMessage('ask');
        assert.notEqual(waitFor(word, 0, 0, 1, deadlineOf(10_000)), 'timed-out');
        assert.equal(word[0], 1, 'answered');
        // A thread busy with turns of its own, neither waiting nor at its event loop,
        // answers it between them: the worker waits a turn, not a yield.
        worker.postMessage('ask');
        const until = Date.now() + 10_000;
        while (Atomics.load(busy, 0) === 0 && Date.now() < until)
        {
            run.answerAsked();
        }
        assert.equal(busy[0], 1, 'answered between turns');

        worker.postMessage('go');
        const gone = await nextSaid();
        assert.deepEqual(gone.released, { texels: { bodies: 1, bytes: 8192, waiting: 0 },
            root: { bodies: 3, bytes: 12288, waiting: 0 } }, 'b, c and d');
        for (let turns = 0; turns < 100 && run.figures().served > 0; turns++)
        {
            await new Promise(resolve=>setTimeout(resolve, 0));
        }
        across.end();
        assert.deepEqual(run.figures().ownersOut, {}, 'nothing of it out');
        assert.equal(run.figures().served, 0);
        for (const kind of ['scratch/', 'texels/', 'channels/'])
        {
            assert.equal(run.under(kind).bodies, 0, `nothing left under ${kind}`);
        }
        assert.deepEqual(tails, []);
    }
    finally
    {
        await worker.terminate();
        system.close();
        await serving;
        run.close();
    }
});

test('a process in a worker that goes without letting go of its names leaves a tail, counted, '
    + 'and nothing under them; a late channel is refused before it takes memory', async()=>{
    /** @type {import('../layers/cache/module.js').OwnerTail[]} */
    const tails = [];
    const run = await openRunCache({ onTail: tail=>tails.push(tail) });
    try
    {
        const across = run.across();
        const asking = acrossOf(run, across);
        const prefix = /** @type {string} */ (asking.own('scratch'));
        assert.ok(run.reader.hold(`${prefix}x`, 4096));
        assert.equal(asking.release('scratch/99/', 0), null, 'not its own');
        across.end();
        assert.deepEqual(tails.map(tail=>[tail.prefix, tail.bodies, tail.why]),
            [[prefix, 1, 'unreleased']]);
        assert.equal(run.under(prefix).bodies, 0, 'taken back as it went');
        assert.deepEqual(run.figures().ownersOut, {});
        assert.equal(run.figures().ownerTails.owners, 1);
        assert.throws(()=>across.handlers.cache.serve('texels'), /ended/);
        assert.equal(run.under('channels/').bodies, 0);
        assert.equal(run.figures().served, 0);
    }
    finally
    {
        run.close();
    }
});

test('the run\'s own scratches (its presenter\'s) are held under names of its own, let go of '
    + 'with the run', async()=>{
    /** @type {import('../layers/cache/module.js').OwnerTail[]} */
    const tails = [];
    const run = await openRunCache({ onTail: tail=>tails.push(tail) });
    const room = run.scratch('present/converted').bytes(10_000);
    assert.ok(room.buffer instanceof SharedArrayBuffer);
    const [prefix] = Object.keys(run.figures().ownersOut);
    assert.match(prefix, /^scratch\/\d+\/$/);
    assert.equal(run.under(prefix).hotBytes, grainsOf(10_000));
    run.close();
    assert.deepEqual(tails, [], 'no tail: the run took it with it');
});

test('a take of the run\'s account that does not fit lets the cache\'s bodies go, a bundle\'s '
    + 'blocks among them: one keeper, one budget', async()=>{
    const account = testAccount({ machineMemory: 64 << 20 });
    const run = await openRunCache({ account: account.machine });
    try
    {
        assert.ok(run.reader.put('blocks/game/1', new Uint8Array(8 << 20)));
        const guest = openAccount(account.machine, { room: run.room });
        assert.equal(guest.take(56 << 20, 'guest'), true, 'room made of the block');
        assert.equal(run.reader.look('blocks/game/1'), null, 'the block let go for it');
        assert.equal(run.figures().roomMade, 1);
    }
    finally
    {
        run.close();
    }
});

/** @type {['frame' | 'range' | 'place', string][]} */
const SHORT_TAKES = [['frame', 'a frame\'s page (a fault)'],
    ['range', 'the frames of a heap\'s 4 MiB grow (a run, HeapAlloc\'s reach)'],
    ['place', 'a range of the run\'s own']];
for (const [what, taker] of SHORT_TAKES)
{
    for (const keepers of [true, false])
    {
        test(`${taker} asked where the pages are short and the account is not, on ${keepers
            ? 'the keeper\'s thread, waiting' : 'another thread, the keeper\'s idle'}, is given`
            + ' the cache\'s blocks at once, no sweep coming', async()=>{
            const { shortOfPages, takeShort } = await import('./short-of-pages.fixture.js');
            const short = await shortOfPages();
            try
            {
                const ended = keepers
                    ? await takeShort(short.run, what, short.frame, short.space)
                    : await new Promise((resolve, reject)=>{
                        const worker = new Worker(new URL('./short-of-pages.worker.fixture.js',
                            import.meta.url), { workerData: { memory: short.run.memory, what,
                            frame: short.frame } });
                        worker.once('message', resolve);
                        worker.once('error', reject);
                    });
                assert.equal(ended.refused, undefined, ended.refused);
                assert.equal(ended.answer, 'ok');
                // Well inside the taker's second: given as it asked, not at a bound.
                assert.ok(ended.ms < 500, `${ended.ms} ms`);
                assert.ok(short.home.figures().gaveForDemand > 0, 'the blocks left for it');
            }
            finally
            {
                short.close();
            }
        });
    }
}

test('a scratch held where the pages are short and the account is not is given the room of the '
    + 'cache\'s blocks: the keeper makes it of its own, no want waited for', async()=>{
    const { shortOfPages } = await import('./short-of-pages.fixture.js');
    const short = await shortOfPages();
    try
    {
        const room = short.home.reader.hold('scratch/1/frame', 4 << 20, { urgent: true });
        assert.ok(room !== null && room.byteLength === 4 << 20, 'held');
        assert.equal(short.run.pages.demand(), 0, 'nothing left wanted');
    }
    finally
    {
        short.close();
    }
});

test('what a process reserved and did not commit is taken back as it ends, not by time', async()=>{
    // Its worker terminated mid-write: nothing else would ever take the room back.
    const run = await openRunCache({ budget: 64 << 20 });
    try
    {
        const ended = run.across();
        const going = acrossOf(run, ended);
        const staying = acrossOf(run);
        const place = new Int32Array(PLACE_WORDS);
        assert.ok(going.keeper.reserve('shared/frame', 9000, 0, place));
        assert.ok(staying.keeper.reserve('shared/other', 100, 0, place));
        assert.equal(run.figures().takenBack, 0);
        ended.end();
        assert.equal(run.figures().takenBack, 1, 'the one of the process that ended');
    }
    finally
    {
        run.close();
    }
});

test('a process joined to the run\'s cache is handed real scratches: '
    + 'a presenter and a GL context made over them do not throw', async()=>{
    const run = await openRunCache({ budget: 16 << 20 });
    try
    {
        const { joinedScratches } = await import('./run-cache.js');
        const { createPresenter } = await import('../layers/graphics/webgpu/internal/presenter.js');
        const { createFakeDevice } = await import(
            '../layers/graphics/webgpu/internal/fake-device.fixture.js');
        const { createGlContext } = await import('../layers/graphics/opengl/context.js');
        const joined = joinedScratches({ reader: run.reader, own: run.own });
        const gpu = createFakeDevice();
        const presenter = createPresenter({ device: gpu.device, queue: gpu.queue,
            screen: gpu.screen, canvas: gpu.canvas, now: ()=>0, scratches: joined.scratch });
        assert.equal(typeof presenter.show, 'function');
        const gl = createGlContext({ holds: (/** @type {string} */ name, /** @type {number} */ length)=>
            joined.hold(name, length) });
        assert.equal(typeof gl, 'object');
        const bytes = joined.scratch('present/converted').bytes(64);
        assert.equal(bytes.length >= 64, true);
        joined.close();
    }
    finally
    {
        run.close();
    }
});

test('its memory is listed with the caches whose bodies it holds while buffers are watched',
    async()=>{
        const stop = watchBuffers('test');
        const run = await openRunCache({ budget: 64 << 20 });
        try
        {
            assert.ok(run.reader.put('texels/a', new Uint8Array(4096)));
            assert.ok(acrossOf(run).keeper.reserve('translations/m', 5000, 0,
                new Int32Array(PLACE_WORDS)));
            const listed = buffersListed().filter(one=>one.layer === 'cellar');
            assert.equal(listed.length, 1, 'one memory');
            assert.equal(listed[0].purpose, 'run cache (texels, translations)');
        }
        finally
        {
            run.close();
            stop();
        }
    });

test('a body kept in the origin\'s store is the next run\'s; one the only copy for this run is not',
    async()=>{
        const { fakeOpfs } = await import('../layers/filesystem/internal/opfs.fixture.js');
        const { STORE_FOLDER } = await import('../layers/cache/store.js');
        const opfs = fakeOpfs();
        const first = await openRunCache({ budget: 16 << 20, store: opfs.root,
            onLoss: detail=>assert.fail(detail) });
        assert.equal(first.persistent, true);
        const kept = new Uint8Array(70_000).map((_, i)=>i * 13);
        assert.ok(first.reader.put('kept/a', kept, reserveFlags({ disk: 'kept', idle: 'stay' })));
        assert.ok(first.reader.put('run/b', new Uint8Array(5000).fill(9),
            reserveFlags({ onlyCopy: true, disk: 'run' })));
        assert.equal(first.save(), true);
        first.close();
        assert.ok(opfs.names(STORE_FOLDER).some(file=>file.startsWith('pack')));

        const second = await openRunCache({ budget: 16 << 20, store: opfs.root,
            onLoss: detail=>assert.fail(detail) });
        try
        {
            assert.equal(second.reader.look('kept/a'), 'cold', 'named in the first run\'s index');
            assert.equal(second.reader.with('kept/a', (/** @type {Uint8Array} */ body)=>
                body.every((byte, i)=>byte === kept[i]), { wait: true }), true, 'read back whole');
            assert.equal(second.reader.look('run/b'), null, 'the first run\'s alone');
        }
        finally
        {
            second.close();
        }
    });

test('what a process keeps of the files it read across holds to its bound, and none is written',
    async()=>{
        const { fakeOpfs } = await import('../layers/filesystem/internal/opfs.fixture.js');
        const { cacheSpace } = await import('../layers/cache/module.js');
        const opfs = fakeOpfs();
        let at = 0;
        const run = await openRunCache({ budget: 64 << 20, store: opfs.root, now: ()=>at++ });
        const chunks = cacheSpace(run.reader, 'volume');
        const chunk = new Uint8Array(64 << 10);
        for (let n = 0; n < 400; n++)
        {
            assert.equal(chunks.put(`2.0\0${n}`, chunk.fill(n)), true);
            assert.equal(chunks.with(`2.0\0${n}`, bytes=>bytes[0]), n & 0xff, 'the last is there');
        }
        const { bytes, hotBytes } = run.under('volume/');
        assert.ok(hotBytes <= 8 << 20, `${hotBytes} bytes in memory`);
        assert.equal(bytes, hotBytes, 'what went is nowhere');
        run.close();
    });

test('a store another run holds: the cache\'s disk is the run\'s own folder, and it is said',
    async()=>{
        const { fakeOpfs } = await import('../layers/filesystem/internal/opfs.fixture.js');
        const { openRunFolder } = await import('../layers/filesystem/internal/run-folder.js');
        const opfs = fakeOpfs();
        const holder = await openRunCache({ budget: 16 << 20, store: opfs.root });
        /** @type {string[]} */
        const lost = [];
        let folders = 0;
        const second = await openRunCache({ budget: 16 << 20, store: opfs.root,
            runFolder: ()=>{
                folders++;
                return openRunFolder({ root: opfs.root });
            },
            onLoss: detail=>lost.push(detail) });
        try
        {
            assert.equal(lost.length, 1);
            assert.match(lost[0],
                /the origin's store did not open \(.*in use.*\): nothing this run keeps/);
            assert.equal(second.persistent, false);
            assert.match(String(second.figures().storeLost), /in use/);
            assert.equal(folders, 1, 'the run\'s folder opened, as the store did not');
            assert.equal(second.figures().diskLost, null, 'and its disk is there');
        }
        finally
        {
            second.close();
            holder.close();
        }
    });

test('the store\'s other versions go as it opens', async()=>{
    const { fakeOpfs } = await import('../layers/filesystem/internal/opfs.fixture.js');
    const { STORE_FOLDER } = await import('../layers/cache/store.js');
    const opfs = fakeOpfs();
    await opfs.root.getDirectoryHandle('bottlify-cache.v0', { create: true });
    await opfs.root.getDirectoryHandle('bottlify-runs', { create: true });
    const run = await openRunCache({ budget: 16 << 20, store: opfs.root });
    run.close();
    assert.deepEqual(opfs.names('').sort(), ['bottlify-runs', STORE_FOLDER].sort());
});

test('a reserve under a space already known makes no string', async()=>{
    // Thousands a frame of the translator's and the graphics layer's: garbage the
    // tab's collector pays for. Counted where the run cache makes it.
    const run = await openRunCache({ budget: 16 << 20 });
    try
    {
        assert.ok(run.reader.reserve('translations/a', 100, 0));
        const slice = String.prototype.slice;
        let made = 0;
        String.prototype.slice = function(/** @type {any[]} */ ...args){
            made += new Error().stack?.includes('run-cache.js') ? 1 : 0;
            return slice.apply(this, /** @type {any} */ (args));
        };
        try
        {
            assert.ok(run.reader.reserve('translations/b', 100, 0));
        }
        finally
        {
            String.prototype.slice = slice;
        }
        assert.equal(made, 0);
        assert.deepEqual(Object.keys(run.figures().spaces), ['translations']);
    }
    finally
    {
        run.close();
    }
});

test('two processes holding their first register block get independent storage', async t=>{
    const run = await openRunCache();
    t.after(()=>run.close());
    const parent = createCacheModule();
    const child = createCacheModule();
    const options = { reader: run.reader, own: run.own };
    const a = await parent.create(options);
    const b = await child.create(options);
    const first = a.space('cpu/contexts').hold('1', 512);
    assert.ok(first);
    first.bytes.fill(17);
    const other = b.space('cpu/contexts');
    const second = other.hold('1', 512);
    assert.ok(second);
    second.bytes.fill(34);
    assert.equal(first.bytes[40], 17, 'the suspended process owns its saved flags');
    assert.ok(a.space('shared').put('body', Uint8Array.of(71)));
    assert.equal(b.space('shared').with('body', bytes=>bytes[0]), 71);
    await parent.dispose();
    assert.equal(second.bytes[40], 34);
    assert.equal(other.hold('1', 512), null, 'the child still owns its saved registers');
    assert.equal(second.bytes[40], 34);
    second.release();
    const again = other.hold('1', 512);
    assert.ok(again);
    again.bytes.fill(51);
    first.release();
    second.release();
    assert.equal(again.bytes[40], 51);
    assert.equal(run.under('scratch/').bodies, 1, 'a stale release cannot abandon a new hold');
    await child.dispose();
    assert.equal(run.under('scratch/').bodies, 0);
    assert.equal(other.hold('late', 512), null);
    again.release();
    assert.equal(run.figures().ownerTails.owners, 0);
});

test('a sweep keeps the most placed by two numbers of the keeper\'s: it makes no report, looks at'
    + ' no record and allocates nothing, and weighs the spaces again only once an eighth more is'
    + ' placed than they were weighed at', async t=>{
    const KIB = 1024;
    const { shared, ...keeper } = await openKeeper({ budget: 64 << 20, disk: null });
    const reader = createReader({ shared, keeper: { ...keeper.calls } });
    /** Places `count` bodies of a block each. @param {string} name @param {number} count */
    const place = (name, count)=>{
        for (let n = 0; n < count; n++)
        {
            assert.ok(reader.put(`reads/${name}/${n}`, new Uint8Array(16 * KIB)));
        }
    };
    const reports = t.mock.method(keeper, 'figures');
    let weighed = 0;
    const peak = placedPeak(keeper, ()=>{
        weighed++;
        return { reads: keeper.under('reads/') };
    });
    /** Whether a sweep weighed. */
    const weighs = ()=>{
        weighed = 0;
        peak.sweep();
        return weighed;
    };
    assert.equal(weighs(), 0, 'nothing placed');
    place('first', 64);
    assert.equal(weighs(), 1, 'the first peak');
    assert.equal(weighs(), 0, 'no more placed');
    place('sixteenth', 4);
    assert.equal(weighs(), 0);
    place('eighth', 4);
    assert.equal(weighs(), 0, 'an eighth, not past it');
    place('past', 1);
    assert.equal(weighs(), 1);
    place('more', 4);
    assert.equal(weighs(), 0);
    const most = keeper.placedBytes();
    keeper.drop('reads/more/0');
    keeper.drop('reads/more/1');
    const short = peak.look();
    assert.deepEqual([short.placedBytes, short.weighedAt, short.spaces.reads.placedBytes],
        [77 * 16 * KIB, 73 * 16 * KIB, 73 * 16 * KIB], 'short of the peak, and said');
    assert.equal(short.placedBytes, most);
    // Asked for at a peak, the spaces are weighed at it.
    place('late', 3);
    const now = peak.look();
    assert.deepEqual([now.placedBytes, now.weighedAt, now.spaces.reads.placedBytes],
        [78 * 16 * KIB, 78 * 16 * KIB, 78 * 16 * KIB]);
    const bytes = await bytesPerCall(()=>peak.sweep());
    assert.ok(bytes < 1, `${bytes.toFixed(1)} bytes a sweep`);
    assert.equal(reports.mock.callCount(), 0, 'no report made');
    keeper.close();
});

test('the run\'s figures look at no record: as many loads with a thousand bodies as with ten',
    async()=>{
        const run = await openRunCache({ budget: 64 << 20 });
        const put = (/** @type {number} */ from, /** @type {number} */ to)=>{
            for (let n = from; n < to; n++)
            {
                assert.ok(run.reader.put(`${n % 2 === 0 ? 'reads' : 'texels'}/${n}`,
                    new Uint8Array(100)));
            }
        };
        const loads = ()=>{
            const { load } = Atomics;
            let count = 0;
            Atomics.load = /** @type {any} */ ((/** @type {any} */ of, /** @type {any} */ at)=>{
                count++;
                return load(of, at);
            });
            try
            {
                run.figures();
            }
            finally
            {
                Atomics.load = load;
            }
            return count;
        };
        try
        {
            put(0, 10);
            const few = loads();
            put(10, 1000);
            // A segment more is a few loads, a record more is none.
            assert.ok(loads() < few + 100, `${loads()} loads, ${few} with ten bodies`);
            assert.equal(run.figures().spaces.texels.bodies, 500);
        }
        finally
        {
            run.close();
        }
    });

test('the run\'s cache makes no report at a tick of its timer', async t=>{
    /** @type {() => void} */
    let tick = ()=>{};
    const timers = t.mock.method(globalThis, 'setInterval', (/** @type {() => void} */ run)=>{
        tick = run;
        return { unref(){} };
    });
    const run = await openRunCache({ budget: 64 << 20 });
    timers.mock.restore();
    for (let n = 0; n < 1000; n++)
    {
        assert.ok(run.reader.put(`reads/${n}`, new Uint8Array(100)));
    }
    tick();
    const placed = run.figures();
    assert.equal(placed.spacesPeakAt, placed.placedBytesPeak);
    // The keeper's own sweep is in it, a list or two; its report was 5 KB.
    const bytes = await bytesPerCall(()=>tick(), { calls: 2000 });
    assert.ok(bytes < 1000, `${bytes.toFixed(1)} bytes a tick`);
    run.close();
});

test('frames put out and brought back for as long as a run lasts take the disk only for those out'
    + ' at once, and the cache keeps to what they leave', async()=>{
    const { fakeOpfs } = await import('../layers/filesystem/internal/opfs.fixture.js');
    const MIB = 1 << 20;
    const FRAME = 65536;
    const memory = await createMemory({ memory: { hot: 32 * MIB, limit: 64 * MIB }, threads: 8 });
    const disk = fakeOpfs({ quota: 24 * MIB });
    const run = await openRunCache({ memory: memory.arena, pages: memory.pages,
        store: disk.root, sweepMs: Infinity });
    try
    {
        const file = run.pageFile;
        assert.ok(file);
        const view = new Uint8Array(memory.memory.buffer, memory.place(FRAME), FRAME);
        const out = new Int32Array(128).fill(-1);
        let seed = 7;
        for (let round = 0; round < 1500; round++)
        {
            seed = (seed * 1103515245 + 12345) >>> 0;
            const frame = (seed >>> 8) % out.length;
            if (out[frame] >= 0)
            {
                assert.equal(file.restore(`frames/1/${frame}.${out[frame]}`, view), true);
                assert.equal(view[9], out[frame] & 0xff, 'as it was put out');
                file.drop(`frames/1/${frame}.${out[frame]}`);
            }
            view.fill(round);
            assert.equal(file.evict(`frames/1/${frame}.${round}`, view), true, `round ${round}`);
            out[frame] = round;
        }
        assert.ok(disk.used() <= 9 * MIB, `${disk.used()} bytes of the disk for 8 MiB of frames`);
    }
    finally
    {
        run.close();
        memory.close();
    }
});

test('a frame put out on the run\'s thread is read back by a process in a worker, and the other'
    + ' way: two processes short of memory put out each other\'s and both read what they wrote',
async()=>{
    const { fakeOpfs } = await import('../layers/filesystem/internal/opfs.fixture.js');
    const MIB = 1 << 20;
    const FRAME = 65536;
    const memory = await createMemory({ memory: { hot: 32 * MIB, limit: 96 * MIB }, threads: 8 });
    const disk = fakeOpfs();
    const run = await openRunCache({ memory: memory.arena, pages: memory.pages,
        store: disk.root, sweepMs: Infinity });
    const across = run.across();
    try
    {
        const far = acrossOf(run, across).pageFile;
        const here = run.pageFile;
        assert.ok(here);
        const at = memory.place(FRAME);
        const view = new Uint8Array(memory.memory.buffer, at, FRAME);
        view.fill(1);
        assert.equal(here.evict('frames/1/0.1', view), true);
        view.fill(0);
        assert.equal(far.restore('frames/1/0.1', view), true);
        assert.equal(view[9], 1);
        assert.equal(far.byFrame.evict('frames/2/', 0, 1, at, FRAME), true);
        assert.equal(here.restore('frames/2/0.1', view), true);
        far.drop('frames/1/0.1');
        here.drop('frames/2/0.1');

        memory.place(FRAME);
        const count = 600;
        const spaces = [here, far].map((pageFile, n)=>{
            const table = new Uint32Array(memory.memory.buffer, memory.place(count * 4), count);
            for (let frame = 0; frame < count; frame++)
            {
                mapFrame(table, at, frame, -1);
            }
            const quiet = openQuiet({ memory: memory.memory, slots: 8, identity: memory.identity,
                at: memory.place(quietBytes({ slots: 8 })) });
            const frames = openFrames({ memory: memory.memory, table, nullFrame: at, quiet,
                pages: memory.pages, pageFile, prefix: `frames/${n + 1}/`,
                at: memory.place(framesBytes({ count, pageCount: memory.pages.count })) });
            return { table, frames };
        });
        /** @param {typeof spaces[number]} space @param {number} frame */
        const wordOf = ({ table, frames }, frame)=>{
            let answer = frames.fault(frame);
            for (let tries = 0; tries < 50 && answer === 'later'; tries++)
            {
                spaces.forEach(one=>one.frames.settle());
                answer = frames.fault(frame);
            }
            assert.equal(answer, 'ok', `frame ${frame}`);
            return new Uint32Array(memory.memory.buffer, frameAt(table, frame), 1);
        };
        // One fills the RAM; the other, with nothing of its own to put out, puts out the first's.
        spaces.forEach((space, n)=>{
            assert.equal(space.frames.map(0, count * FRAME, { deferred: true }), 'ok');
            for (let frame = 0; frame < count; frame++)
            {
                wordOf(space, frame)[0] = n * 1000 + frame;
            }
        });
        const wrong = spaces.flatMap((space, n)=>Array.from({ length: count },
            (_, frame)=>wordOf(space, frame)[0] - n * 1000 - frame)).filter(Boolean);
        assert.deepEqual(wrong, []);
        assert.ok(spaces.some(({ frames })=>frames.figures().othersPutOut > 0), 'each other\'s');
        assert.ok(disk.used() <= 2 * count * FRAME, `${disk.used()} bytes, a slot a frame at most`);
    }
    finally
    {
        across.end();
        run.close();
        memory.close();
    }
});

test('a cold body waited for with the run\'s memory full of cold frames has one go for it: the'
    + ' cache\'s reader hears why it was refused', async()=>{
    const { home, space, close } = await fullOfFrames(async({ reader })=>{
        assert.equal(reader.put('blocks/7', new Uint8Array(65536).fill(7), 0), true);
        assert.equal(reader.coolNow('blocks/7'), true);
    });
    const was = space.figures().evictions;
    assert.equal(home.reader.look('blocks/7'), 'cold');
    assert.equal(home.reader.with('blocks/7', body=>body[65535], { wait: true }), 7);
    assert.ok(space.figures().evictions > was);
    close();
});

/** How a thread beside the keeper's opens its reader, given the run it joined. */
const FAR_READERS = {
    'a graphics worker': `channelSpace(extra.joined, extra.served,
        { pages: run.pages, identity: run.identity }).space`,
    'a process in a worker of its own': `cacheSpace(remoteCache(extra.joined,
        openLink(extra.end, {}), run.pages).reader, 'texels')`,
};
for (const [who, open] of Object.entries(FAR_READERS))
{
    test(`room ${who} must have is asked of the program's frames, as the keeper's thread asks`,
        async()=>{
            const worker = new Worker(`
                const { parentPort, workerData } = require('node:worker_threads');
                Promise.all([workerData.cellar, workerData.cache, workerData.runCache]
                    .map(url=>import(url))).then(async([{ joined, openLink },
                    { cacheSpace, channelSpace }, { remoteCache }])=>{
                    const run = await joined();
                    const { extra } = run;
                    const space = ${open};
                    parentPort.once('message', ()=>{
                        let said;
                        try
                        {
                            said = space.hold('1', 8 * 65536, { urgent: true })?.bytes.byteLength;
                        }
                        catch (e){
                            said = e.message;
                        }
                        parentPort.postMessage(said);
                    });
                    parentPort.postMessage('ready');
                }).catch(e=>parentPort.postMessage(e.stack));`, { eval: true,
                workerData: { cellar: import.meta.resolve('@bottlify/cellar'),
                    cache: new URL('../layers/cache/module.js', import.meta.url).href,
                    runCache: new URL('./run-cache.js', import.meta.url).href } });
            const heard = ()=>new Promise((resolve, reject)=>{
                worker.once('message', resolve);
                worker.once('error', reject);
            });
            const { a, b } = createLinkMemory(CACHE_CALLS);
            /** @type {(() => void)[]} */
            const ends = [];
            const { space, close } = await fullOfFrames(async(home, run)=>{
                const across = home.across();
                const system = openLink(a, across.handlers, { words: across.words });
                system.serve();
                ends.push(()=>across.end(), ()=>system.close(), ()=>home.close());
                const ready = heard();
                await run.attach(worker, { extra: { joined: { shared: home.join().shared }, end: b,
                    served: home.serve('texels') } });
                assert.equal(await ready, 'ready');
            }, 24 << 20);
            const gives = setInterval(()=>space.settle(), 1);
            try
            {
                const said = heard();
                worker.postMessage('go');
                assert.equal(await said, 8 * 65536);
                assert.ok(space.figures().evictions > 0, 'the frames made it');
            }
            finally
            {
                clearInterval(gives);
                await worker.terminate();
                ends.forEach(end=>end());
                close();
            }
        });
}
