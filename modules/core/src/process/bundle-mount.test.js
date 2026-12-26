/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A bundle's blocks fetched into where the run's cache keeps them: no array of
 * the range on our side, the checksums checked where the bytes landed, and
 * one request for a block's room.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, open as openFile, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import zlib from 'node:zlib';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../cork/src/index.js';
import { createCorkHost } from '../layers/cpu/internal/cork-host.js';
import { createWriteClock } from '../layers/cpu/internal/write-clock.js';
import { backDisjoint } from '../layers/cpu/disjoint-frames.fixture.js';
import { testAccount, testRun } from '../layers/cpu/testing.fixture.js';
import { createHandleTable } from '../layers/kernel/internal/handles.js';
import { createAccessors } from '../layers/memory/internal/accessors.js';
import { Access, RegionKind, createRegionMap } from '../layers/memory/internal/regions.js';
import { createGuest } from '../layers/win32/common/guest.js';
import { createFileFunctions } from '../layers/win32/kernel32/files.js';
import { accessibleSpan } from '../layers/win32/kernel32/process-memory.js';
import { PAGE_STATE, createHeapFunctions } from '../layers/win32/kernel32/heap.js';
import { READ_AHEAD_BYTES, mountBundle } from './bundle-mount.js';
import * as recordFrames from '../../../cork/src/runtime/record-frame.js';
import { openRunCache } from './run-cache.js';
import { fullOfFrames } from './full-of-frames.fixture.js';
import { createEvents } from '../events.js';
import { fileFetcher, writeBundle } from '../bundle-node.js';
import { Codec, HEADER_SIZE } from '../layers/filesystem/internal/bundle/format.js';
import { BLOCK_MISS } from '../layers/filesystem/internal/bundle/source.js';
import { fromBytes, fromRead } from '../bundle-fetch.fixture.js';
import { placesLength, pour, rangeFetcher } from '../bundle-fetch.js';
import { served } from '../served-ranges.fixture.js';
import { openWorker as openThread } from '../system/open-worker.js';

const BLOCK = 4096;

/**
 * Whether a request is for the container's blocks rather than its header or
 * its index: the blocks lie between the two.
 *
 * @param {number} offset @param {Uint8Array} container
 */
const inBlocks = (offset, container)=>offset >= HEADER_SIZE && offset < Number(
    new DataView(container.buffer, container.byteOffset).getBigUint64(0x10, true));
const QUICK = { attempts: 2, baseDelayMs: 1, maxDelayMs: 2 };

/**
 * A bundle of one file, `game.dat`, whose blocks are stored as their first
 * byte says: `S` stored, `D` deflated, `Z` zstd.
 *
 * @param {string} codecs  one letter a block
 * @param {number} [blockSize]
 */
async function containerOf(codecs, blockSize = BLOCK){
    const file = new Uint8Array(codecs.length * blockSize);
    for (let index = 0; index < codecs.length; index++)
    {
        const block = file.subarray(index * blockSize, (index + 1) * blockSize);
        // Compressible, and each block its own.
        block.fill(index + 1);
        block[0] = codecs.charCodeAt(index);
        block[1] = index;
    }
    const directory = await mkdtemp(join(tmpdir(), 'bottlify-mount-'));
    try
    {
        await writeFile(join(directory, 'game.dat'), file);
        await writeBundle({ root: directory, output: join(directory, 'b.btl'), blockSize,
            pack: (/** @type {Buffer} */ block)=>{
                const letter = String.fromCharCode(block[0]);
                if (letter === 'D')
                {
                    return { codec: Codec.DEFLATE_RAW, bytes: zlib.deflateRawSync(block) };
                }
                if (letter === 'Z')
                {
                    return { codec: Codec.ZSTD, bytes: zlib.zstdCompressSync(block) };
                }
                return { codec: Codec.STORED, bytes: block };
            } });
        return { file, container: new Uint8Array(await readFile(join(directory, 'b.btl'))) };
    }
    finally
    {
        await rm(directory, { recursive: true, force: true });
    }
}

/**
 * The bundle mounted on a run's cache, its `fetch` seeing every request.
 *
 * @param {import('../bundle-fetch.js').BundleFetch} fetch
 * @param {{ budget?: number, local?: boolean, retry?: any, home?: any,
 *     framesOf?: () => Promise<typeof recordFrames | null>, openWorker?: any }} [options]
 */
async function mounted(fetch, { budget = 4 << 20, local = false, retry = QUICK, home,
    framesOf = async()=>recordFrames, openWorker } = {})
{
    const run = home ?? await openRunCache({ budget });
    const events = createEvents();
    /** @type {any[]} */
    const retries = [];
    events.on('bundle-retry', (/** @type {any} */ payload)=>retries.push(payload));
    /** @type {any[]} */
    const losses = [];
    events.on('loss', (/** @type {any} */ payload)=>losses.push(payload));
    /** @type {any[]} */
    const divergences = [];
    events.on('divergence', (/** @type {any} */ payload)=>divergences.push(payload));
    const bundle = /** @type {any} */ (await mountBundle({ options: { bundle: {
        fetch, store: null, prefetch: false, prefix: '', local, retry } }, events, home: run,
    framesOf, openWorker }));
    return { run, bundle, retries, losses, divergences, close(){
        bundle.stop();
        run.close();
    } };
}

/**
 * `length` bytes of `game.dat` at `offset`, each part handed to `put` where it
 * lies; the blocks a miss names fetched first.
 *
 * @param {any} bundle @param {number} offset @param {number} length
 * @param {(bytes: Uint8Array, at: number) => void} [put]
 */
async function readOf(bundle, offset, length, put){
    const out = new Uint8Array(length);
    for (let tries = 0; ; tries++)
    {
        try
        {
            /** @param {Uint8Array} bytes @param {number} at */
            const each = (bytes, at)=>{
                out.set(bytes, at);
                put?.(bytes, at);
            };
            bundle.source.readInto('game.dat', offset, length, each);
            return out;
        }
        catch (e){
            const miss = /** @type {any} */ (e);
            if (miss.code !== BLOCK_MISS || tries > 4)
            {
                throw miss;
            }
            await bundle.fetch(miss.blocks);
        }
    }
}

/** A container's fetch that records each request's places as it is made. @param {Uint8Array} container */
function recording(container){
    const fetch = fromBytes(container);
    /** @type {{ offset: number, places: import('../bundle-fetch.js').Places }[]} */
    const asked = [];
    return { asked, fetch: /** @type {import('../bundle-fetch.js').BundleFetch} */ (
        async(offset, places)=>{
            asked.push({ offset, places });
            await fetch(offset, places);
        }) };
}

test('a stored block is fetched into its room in the run\'s cache, no array of the range between',
    async()=>{
        const { file, container } = await containerOf('SSSS');
        const { asked, fetch } = recording(container);
        const run = await mounted(fetch);
        try
        {
            /** @type {Uint8Array[]} */
            const read = [];
            const bytes = await readOf(run.bundle, 0, file.length, part=>read.push(part));
            assert.deepEqual(bytes, file);
            const views = asked.filter(({ offset })=>inBlocks(offset, container))
                .flatMap(({ places })=>places).filter(place=>typeof place !== 'number');
            assert.equal(views.length, 4, 'a place a block, never one for the range');
            assert.ok(views.every(view=>view.length === BLOCK));
            for (const part of read)
            {
                // By place: the run's memory grown meanwhile, its buffer is another object.
                assert.ok(part.buffer instanceof SharedArrayBuffer
                    && views.some(view=>view.byteOffset === part.byteOffset),
                'what a read finds is where the source wrote it');
            }
        }
        finally
        {
            run.close();
        }
    });

test('a block that lands damaged is asked for again, checked where it landed; one that never '
    + 'lands whole leaves nothing reserved, and those that came whole beside it stay', async()=>{
    const { file, container } = await containerOf('SDZS');
    const fetch = fromBytes(container);
    let damage = 1;
    /** @type {import('../bundle-fetch.js').BundleFetch} */
    const flaky = async(offset, places)=>{
        await fetch(offset, places);
        const last = places.filter(place=>typeof place !== 'number').at(-1);
        if (damage > 0 && inBlocks(offset, container) && last instanceof Uint8Array)
        {
            damage--;
            last[last.length - 1] ^= 0xff;
        }
    };
    const run = await mounted(flaky);
    try
    {
        assert.deepEqual(await readOf(run.bundle, 0, file.length), file);
        assert.equal(run.retries.length, 1, 'the damaged request was asked for again');
        assert.match(run.retries[0].reason, /arrived damaged/);
    }
    finally
    {
        run.close();
    }

    damage = Infinity;
    const broken = await mounted(flaky);
    try
    {
        await assert.rejects(readOf(broken.bundle, 0, file.length), /did not arrive in 2 attempts/);
        const held = broken.run.under('blocks/');
        assert.deepEqual([held.bodies, held.bytes], [3, 3 * BLOCK],
            'no room or packed bytes left reserved for it');
    }
    finally
    {
        broken.close();
    }
});

test('blocks are checked on the unpacker\'s thread once it is there: the engine\'s is not held by '
    + 'them, damage found or not', async()=>{
    // Two halves, the second past what a read of the first asks ahead.
    const size = READ_AHEAD_BYTES / 4;
    const { file, container } = await containerOf('SDZSSSSSSSSSSDZS', size);
    const fetch = fromBytes(container);
    let damage = 0;
    /** Told of each place as it is filled, as a fetch that streams tells.
     * @type {import('../bundle-fetch.js').BundleFetch} */
    const streamed = async(offset, places, /** @type {any} */ watch)=>{
        const into = [...places];
        await fetch(offset, places);
        for (const [place, view] of into.entries())
        {
            if (view instanceof Uint8Array && inBlocks(offset, container))
            {
                view[view.length - 1] ^= damage-- > 0 ? 0xff : 0;
                watch?.filled?.(place);
            }
        }
    };
    const run = await mounted(streamed, { budget: 64 << 20 });
    try
    {
        const far = size * 12;
        assert.ok(Buffer.from(file.buffer, 0, size).equals(await readOf(run.bundle, 0, size)));
        while (run.bundle.unpacked().blocks === 0)
        {
            await new Promise(resolve=>setTimeout(resolve, 5));
        }
        const before = run.bundle.unpacked().blocks;
        damage = 1;
        assert.ok(Buffer.from(file.buffer, far).equals(
            await readOf(run.bundle, far, file.length - far)));
        assert.equal(run.retries.length, 1);
        assert.match(run.retries[0].reason, /arrived damaged/);
        assert.ok(run.bundle.unpacked().blocks - before >= 5,
            'the four, stored ones too, and the damaged one again');
    }
    finally
    {
        run.close();
    }
});

test('the thread lost in the middle of a request: what it was asked for is brought again, and what '
    + 'came whole before is kept', async()=>{
    const size = READ_AHEAD_BYTES / 4;
    const { file, container } = await containerOf('SDZSSSSSSSSSSDZS', size);
    const server = await served(container);
    /** @type {any[]} */
    const workers = [];
    const run = await mounted(rangeFetcher(server.url), { budget: 64 << 20,
        openWorker: async(/** @type {[URL, string]} */ ...asked)=>{
            const worker = await openThread(...asked);
            workers.push(worker);
            return worker;
        } });
    try
    {
        assert.ok(Buffer.from(file.buffer, 0, size).equals(await readOf(run.bundle, 0, size)));
        while (run.bundle.unpacked().blocks === 0)
        {
            await new Promise(resolve=>setTimeout(resolve, 5));
        }
        const before = run.bundle.unpacked().requests;
        server.state.how = 'silent';
        const far = size * 12;
        const read = readOf(run.bundle, far, file.length - far);
        while (run.bundle.unpacked().requests === before)
        {
            await new Promise(resolve=>setTimeout(resolve, 5));
        }
        // Its first half comes, and no more; then the thread goes.
        await new Promise(resolve=>setTimeout(resolve, 50));
        server.state.how = 'whole';
        await workers.at(-1).raw.terminate();
        assert.ok(Buffer.from(file.buffer, far).equals(await read), 'the read has its bytes');
        assert.equal(run.bundle.unpacked().lost, 1, 'the one ended, none before it');
        assert.match(run.retries[0].reason, /thread that fetched it is gone/);
        assert.equal(run.losses.length, 0);
    }
    finally
    {
        run.close();
        server.close();
    }
});

test('many reads apart have on their way what they want and no more ahead than its bound',
    async()=>{
        const small = 64 << 10;
        const { file, container } = await containerOf('S'.repeat(512), small);
        const source = fromBytes(container);
        let out = 0;
        let most = 0;
        const run = await mounted(async(offset, places)=>{
            const bytes = inBlocks(offset, container) ? placesLength(places) : 0;
            most = Math.max(most, out += bytes);
            await new Promise(resolve=>setTimeout(resolve, 20));
            await source(offset, places);
            out -= bytes;
        }, { budget: 64 << 20 });
        try
        {
            const reads = 14;
            await Promise.all(Array.from({ length: reads }, async(_, k)=>{
                const at = k * READ_AHEAD_BYTES + 5 * small;
                assert.ok(Buffer.from(file.buffer, at, small).equals(
                    await readOf(run.bundle, at, small)), `read ${k}`);
            }));
            assert.ok(most > 4 * READ_AHEAD_BYTES, `${most} bytes: read ahead still`);
            assert.ok(most <= (16 << 20) + reads * small, `${most} bytes on their way at once`);
        }
        finally
        {
            run.close();
        }
    });

test('an answer short or long is a failure asked for again', async()=>{
    const { file, container } = await containerOf('SS');
    for (const cut of [-1, 1])
    {
        let wrong = 1;
        const fetch = fromRead((offset, length)=>container.subarray(offset,
            offset + length + (inBlocks(offset, container) && wrong-- > 0 ? cut : 0)));
        const run = await mounted(fetch);
        try
        {
            assert.deepEqual(await readOf(run.bundle, 0, file.length), file);
            assert.equal(run.retries.length, 1, `${cut < 0 ? 'short' : 'long'}: asked again`);
            assert.match(run.retries[0].reason, cut < 0 ? /short read/ : /long read/);
        }
        finally
        {
            run.close();
        }
    }
});

// Doom 3 at 512 MB with no store: its 485 MB bundle fetched again and again, every block
// the cache let go of for room gone though the run had a disk to keep it on.
test('a block the run\'s cache pushed out for room is not fetched again where the run has a'
    + ' disk: a bundle read three times over in a cache smaller than it, fetched once', async()=>{
    const { fakeOpfs } = await import('../layers/filesystem/internal/opfs.fixture.js');
    const { openRunFolder } = await import('../layers/filesystem/internal/run-folder.js');
    const size = 1 << 16;
    const { file, container } = await containerOf('S'.repeat(400), size);
    const { asked, fetch } = recording(container);
    const runFolder = await openRunFolder({ root: fakeOpfs().root });
    const run = await mounted(fetch, { home: await openRunCache({ budget: 16 << 20, runFolder }) });
    try
    {
        for (let round = 0; round < 3; round++)
        {
            for (let at = 0; at < file.length; at += size)
            {
                assert.deepEqual(await readOf(run.bundle, at, 16), file.subarray(at, at + 16));
            }
        }
        const fetched = asked.filter(({ offset })=>inBlocks(offset, container))
            .reduce((sum, { places })=>sum + placesLength(places), 0);
        assert.equal(fetched, file.length, `the bundle's ${file.length} bytes fetched once`);
        assert.ok(run.run.figures().cooled > 0, 'what was pushed out went to the disk');
    }
    finally
    {
        run.close();
    }
});

// A block fetched ahead with no room was still asked for, its bytes dropped as they came,
// and asked for again when a read wanted it.
test('a block a read waits on is given room before those fetched ahead of it, and one fetched'
    + ' ahead with no room at either end of a request is not asked for', async t=>{
    const { file, container } = await containerOf('SSSS');
    const { asked, fetch } = recording(container);
    const home = await openRunCache({ budget: 4 << 20 });
    /** @type {string[]} */
    const reserved = [];
    const reserve = home.reader.reserve.bind(home.reader);
    /** @type {typeof reserve} */
    const roomForTwo = (name, length, flags, options)=>{
        const index = name.slice(name.lastIndexOf('/') + 1);
        reserved.push(index);
        // Room for the first two blocks alone, but where it must be had.
        return Number(index) >= 2 && !options?.urgent ? null
            : reserve(name, length, flags, options);
    };
    t.mock.method(home.reader, 'reserve', roomForTwo);
    const run = await mounted(fetch, { home });
    try
    {
        assert.deepEqual(await readOf(run.bundle, BLOCK, BLOCK), file.subarray(BLOCK, 2 * BLOCK));
        assert.equal(reserved[0], '1', 'the block read waits on first');
        const blocks = asked.filter(({ offset })=>inBlocks(offset, container));
        assert.deepEqual(blocks.map(({ places })=>placesLength(places)), [BLOCK, BLOCK],
            'block 1, then 0 behind it, not the two with no room after them');
    }
    finally
    {
        run.close();
    }
});

test('a block a read waits on is room that must be had: the run\'s memory full of cold frames,'
    + ' they go to the page file for it', async()=>{
    const { file, container } = await containerOf('SSSS');
    const ram = await fullOfFrames();
    const run = await mounted(fromBytes(container), { home: ram.home });
    try
    {
        assert.equal(ram.run.pages.free(), 0, 'the RAM is the frames\'');
        assert.deepEqual(await readOf(run.bundle, BLOCK, BLOCK), file.subarray(BLOCK, 2 * BLOCK));
        const place = run.bundle.source.placeOf('game.dat');
        const nameOf = (/** @type {number} */ index)=>
            `${place.space}/${place.prefix}${place.firstBlock + index}`;
        // Read to its end, it went to the run's disk at once.
        assert.ok(['hot', 'cold'].includes(String(ram.home.reader.look(nameOf(1)))),
            'the block a read waited on is a body of the run\'s cache');
        assert.ok(ram.space.figures().pagesOut >= 1, 'cold frames went out for it');
    }
    finally
    {
        run.close();
        ram.close();
    }
});

test('a block a read waits on that the run\'s cache refuses even as room that must be had is a'
    + ' loss: the read fails saying why, and nothing of it lands outside the cache', async()=>{
    const { container } = await containerOf('SSDZSS');
    const { asked, fetch } = recording(container);
    const { openAccount } = await import('@bottlify/cellar');
    const account = testAccount({ machineMemory: 32 << 20 });
    const home = await openRunCache({ account: account.machine });
    const guest = openAccount(account.machine);
    const { limit, used } = guest.figures();
    assert.equal(guest.take(/** @type {number} */ (limit) - used, 'guest'), true, 'the machine full');
    const run = await mounted(fetch, { home });
    try
    {
        // Block 1 (stored), then block 3 (zstd): the rest of the window fetched ahead.
        for (const index of [1, 3])
        {
            const lost = new RegExp(`block ${index} of bundle bundle \\(${BLOCK} bytes\\) not kept`
                + ' for the read waiting on it: the run\'s cache has no room \\('
                + '.*nothing that could leave');
            await assert.rejects(readOf(run.bundle, index * BLOCK, BLOCK), lost);
            assert.equal(run.losses.length, index === 1 ? 1 : 2, 'said as a loss');
            assert.deepEqual(run.losses.at(-1).api, 'bundle');
            assert.match(run.losses.at(-1).detail, lost);
        }
        assert.deepEqual(asked.filter(({ offset })=>inBlocks(offset, container)), [],
            'nothing asked for: no room, no array of its own to land in');
        assert.equal(run.run.under('blocks/').bodies, 0);
        assert.throws(()=>run.bundle.source.readInto('game.dat', BLOCK, BLOCK, ()=>{}),
            (/** @type {any} */ e)=>e.code === BLOCK_MISS, 'and no bytes of it held elsewhere');
    }
    finally
    {
        run.close();
    }
});

/**
 * A container's fetch that hands out its bytes a block at a time, each after the first once
 * `next` lets it, or fails with what `next` is given.
 *
 * @param {Uint8Array} container
 */
function byBlocks(container){
    /** @type {((failure?: Error) => void)[]} */
    const waiting = [];
    /** @type {import('../bundle-fetch.js').BundleFetch} */
    const fetch = async(offset, places, watch)=>{
        const length = placesLength(places);
        // A place is a block's.
        const sizes = inBlocks(offset, container) ? places.map(place=>placesLength([place]))
            : [length];
        let at = 0;
        await pour(new ReadableStream({ async pull(controller){
            if (at > 0)
            {
                await new Promise((resolve, reject)=>waiting.push(
                    failure=>(failure ? reject(failure) : resolve(undefined))));
            }
            const to = at + /** @type {number} */ (sizes.shift());
            controller.enqueue(container.slice(offset + at, offset + to));
            at = to;
            if (at === length)
            {
                controller.close();
            }
        } }, { highWaterMark: 0 }), places, watch);
    };
    /** @param {Error} [failure] */
    const next = async failure=>{
        while (waiting.length === 0)
        {
            await new Promise(resolve=>setImmediate(resolve));
        }
        waiting.shift()?.(failure);
    };
    return { fetch, waiting, next };
}

for (const codecs of ['SSSS', 'ZZZZ', 'DDDD'])
{
    test(`a read goes on once its own block is in, the rest of the request on its way (${codecs})`,
        async()=>{
            const { file, container } = await containerOf(codecs);
            const { fetch, waiting, next } = byBlocks(container);
            const run = await mounted(fetch);
            try
            {
                assert.deepEqual(await readOf(run.bundle, 0, BLOCK), file.subarray(0, BLOCK));
                assert.equal(waiting.length, 1, 'the second block has not come');
                // A read of a block on its way waits for that block of it alone.
                const third = readOf(run.bundle, 2 * BLOCK, BLOCK);
                await next();
                await next();
                assert.deepEqual(await third, file.subarray(2 * BLOCK, 3 * BLOCK));
                assert.equal(waiting.length, 1);
                await next();
                assert.deepEqual(await readOf(run.bundle, 0, file.length), file);
                assert.equal(run.retries.length, 0);
            }
            finally
            {
                run.close();
            }
        });
}

test('a forward reader has the next blocks on their way while it works, and one that jumps the'
    + ' window of each miss alone', async()=>{
    const small = 32 << 10;
    const { file, container } = await containerOf('S'.repeat(1024), small);
    /** The furthest byte of the file asked for. */
    let end = 0;
    const { asked, fetch } = recording(container);
    const run = await mounted(async(offset, places, watch)=>{
        end = Math.max(end, offset + placesLength(places));
        await fetch(offset, places, watch);
    }, { budget: 64 << 20 });
    try
    {
        const opened = asked.length;
        for (const block of [900, 300, 700, 100])
        {
            await readOf(run.bundle, block * small, small);
        }
        await new Promise(resolve=>setImmediate(resolve));
        const bytes = asked.slice(opened).reduce((sum, one)=>sum + placesLength(one.places), 0);
        assert.ok(bytes <= 4 * READ_AHEAD_BYTES, `${bytes} bytes for four reads apart`);

        end = 0;
        let waited = 0;
        for (let block = 0; block < 300; block++)
        {
            const was = asked.length;
            assert.deepEqual(await readOf(run.bundle, block * small, small, ()=>{}),
                file.subarray(block * small, (block + 1) * small));
            waited += asked.length > was && block > 3 ? 1 : 0;
            // The program at work: what it asked for comes.
            await new Promise(resolve=>setImmediate(resolve));
        }
        assert.ok(waited > 0, 'asked for behind reads of what is here');
        assert.equal(run.bundle.refetched().blocks, 0);
        assert.ok(run.bundle.ahead() > 0);
    }
    finally
    {
        run.close();
    }
});

test('a block on its way as another request beside it fails is not asked for twice', async()=>{
    const small = 32 << 10;
    const { file, container } = await containerOf('S'.repeat(400), small);
    const plain = fromBytes(container);
    const start = Buffer.from(container).indexOf(Buffer.from(file.subarray(0, small)));
    const at = (/** @type {number} */ block)=>start + block * small;
    const [failing, late] = [at(0), at(300)];
    let release = ()=>{};
    const held = new Promise(resolve=>{
        release = ()=>resolve(undefined);
    });
    let asked = 0;
    const run = await mounted(async(offset, places, watch)=>{
        const end = offset + placesLength(places);
        if (offset <= failing && failing < end)
        {
            throw new Error('refused');
        }
        if (offset <= late && late < end)
        {
            asked++;
            await held;
        }
        await plain(offset, places, watch);
    }, { budget: 32 << 20, retry: { attempts: 1 } });
    try
    {
        const block = (/** @type {number} */ index)=>({ index, offset: at(index), packed: small });
        await assert.rejects(run.bundle.fetch([block(0), block(300)]), /refused/);
        const read = readOf(run.bundle, 300 * small, small);
        await new Promise(resolve=>setImmediate(resolve));
        release();
        assert.deepEqual(await read, file.subarray(300 * small, 301 * small));
        assert.equal(asked, 1);
    }
    finally
    {
        run.close();
    }
});

test('what was on its way for a reader is let go of once the program reads elsewhere, no failure',
    async()=>{
        const { fakeOpfs } = await import('../layers/filesystem/internal/opfs.fixture.js');
        const small = 32 << 10;
        const { file, container } = await containerOf('S'.repeat(1024), small);
        const plain = fromBytes(container);
        /** @type {AbortSignal[]} */
        const held = [];
        let hold = false;
        const run = await mounted(async(offset, places, watch)=>{
            if (hold && inBlocks(offset, container))
            {
                const signal = /** @type {AbortSignal} */ (watch?.signal);
                held.push(signal);
                await new Promise((resolve, reject)=>signal.addEventListener('abort',
                    ()=>reject(signal.reason)));
            }
            await plain(offset, places, watch);
        }, { home: await openRunCache({ budget: 64 << 20, store: fakeOpfs().root }) });
        const read = (/** @type {number} */ block)=>readOf(run.bundle, block * small, small);
        try
        {
            await read(0);
            await read(1);
            hold = true;
            await read(2);
            assert.ok(held.length > 0, 'asked for ahead');
            hold = false;
            for (const block of [900, 500, 700])
            {
                assert.ok(held.every(signal=>!signal.aborted), `before block ${block}`);
                await read(block);
            }
            assert.ok(held.every(signal=>signal.aborted));
            await new Promise(resolve=>setImmediate(resolve));
            assert.deepEqual(await readOf(run.bundle, 0, file.length), file);
            assert.deepEqual([run.retries, run.losses], [[], []]);
        }
        finally
        {
            run.close();
        }
    });

test('a request that fails after a read\'s block came is made again without writing that block',
    async()=>{
        const { file, container } = await containerOf('SSSS');
        const { fetch, next } = byBlocks(container);
        /** @type {import('../bundle-fetch.js').Places[]} */
        const asked = [];
        const run = await mounted(async(offset, places, watch)=>{
            asked.push([...places]);
            await fetch(offset, places, watch);
        });
        try
        {
            await readOf(run.bundle, 0, BLOCK);
            const failed = asked.length;
            await next(new Error('the line dropped'));
            await next();
            await next();
            await next();
            assert.deepEqual(await readOf(run.bundle, 0, file.length), file);
            assert.equal(run.retries.length, 1);
            assert.equal(asked[failed][0], BLOCK, 'the block the program reads is passed over');
            assert.ok(asked[failed].slice(1).every(place=>typeof place !== 'number'));
        }
        finally
        {
            run.close();
        }
    });

test('a compressed block\'s packed bytes are held where its decoder reads them, and let go once '
    + 'it is decoded', async()=>{
    const { file, container } = await containerOf('DZ');
    const { asked, fetch } = recording(container);
    const run = await mounted(fetch);
    try
    {
        /** @type {Uint8Array[]} */
        const kept = [];
        assert.deepEqual(await readOf(run.bundle, 0, file.length, part=>kept.push(part)),
            file);
        const [deflated, zstd] = asked.filter(({ offset })=>inBlocks(offset, container))
            .flatMap(({ places })=>places).filter(place=>typeof place !== 'number');
        // Growing shared Wasm memory changes the buffer object, while
        // earlier windows still alias its prefix. Verify actual aliasing.
        assert.equal(kept.length, 2);
        assert.ok(zstd.buffer instanceof SharedArrayBuffer);
        for (const body of kept)
        {
            const same = new Uint8Array(zstd.buffer, body.byteOffset, body.length);
            const first = body[0];
            try
            {
                same[0] ^= 0xff;
                assert.equal(body[0], first ^ 0xff, 'packed and decoded bytes share run memory');
            }
            finally
            {
                same[0] ^= 0xff;
            }
        }
        assert.notEqual(deflated.buffer, zstd.buffer,
            'deflate: an array the platform\'s inflate takes as it is');
        const held = run.run.under('blocks/');
        assert.equal(held.bodies, 2, `the two blocks and no packed bytes (${held.bodies})`);
    }
    finally
    {
        run.close();
    }
});

test('a block of a file on this device that is on its way is waited for to its commit by the read'
    + ' that wants it: no array of its own, no second room', async()=>{
    const { file, container } = await containerOf('SSSS');
    const fetch = fromBytes(container);
    let requests = 0;
    /** @type {(() => void)[]} */
    const held = [];
    /** @type {import('../bundle-fetch.js').Places[]} */
    const asked = [];
    /** @type {import('../bundle-fetch.js').BundleFetch} */
    const slow = async(offset, places)=>{
        // What comes in behind the first read waits until the test lets it go.
        if (inBlocks(offset, container))
        {
            asked.push(places);
            if (++requests === 2)
            {
                await new Promise(resolve=>held.push(()=>resolve(undefined)));
            }
        }
        await fetch(offset, places);
    };
    const run = await mounted(slow, { local: true });
    try
    {
        // Block 0 alone, the rest behind it, held on its way.
        assert.deepEqual(await readOf(run.bundle, 0, BLOCK), file.subarray(0, BLOCK));
        assert.equal(held.length, 1, 'the blocks behind the read are on their way');
        const reading = readOf(run.bundle, BLOCK, BLOCK);
        const early = await Promise.race([reading.then(()=>'read'),
            new Promise(resolve=>setTimeout(()=>resolve('waiting'), 100))]);
        assert.equal(early, 'waiting', 'the read waits for the request its block is on');
        assert.equal(requests, 2, 'and asks for nothing itself');
        held[0]();
        assert.deepEqual(await reading, file.subarray(BLOCK, 2 * BLOCK),
            'the bytes the other request committed');
        assert.equal(requests, 2);
        assert.ok(asked.flat().every(place=>typeof place === 'number'
            || place.buffer instanceof SharedArrayBuffer), 'each block landed in the run\'s cache');
        assert.equal(run.run.under('blocks/').bodies, 4, 'the request behind kept its blocks');
        assert.deepEqual(await readOf(run.bundle, 0, file.length), file);
    }
    finally
    {
        run.close();
    }
});

// A thread reading a block where it lies in the run's cache (an image's frames) finds no
// body of it once the cache let it go: `bring` fetches it again as one, its bytes as they
// were, and a name that is no block of the bundle asks for nothing.
test('a block let go of by the run\'s cache is fetched again as a body when a reader in place'
    + ' asks for it', async()=>{
    const { file, container } = await containerOf('SSDS');
    const { asked, fetch } = recording(container);
    const run = await mounted(fetch);
    try
    {
        assert.deepEqual(await readOf(run.bundle, 0, file.length), file);
        const place = run.bundle.source.placeOf('game.dat');
        const name = `${place.prefix}${place.firstBlock + 2}`;
        const full = `${place.space}/${name}`;
        run.run.reader.drop(full);
        assert.equal(run.run.reader.look(full), null, 'let go of');
        const before = asked.length;
        run.bundle.bring(place.space, `${place.prefix}nothing`);
        run.bundle.bring('elsewhere', name);
        assert.equal(asked.length, before, 'no block of the bundle: nothing asked');
        run.bundle.bring(place.space, name);
        for (let turns = 0; turns < 100 && run.run.reader.look(full) === null; turns++)
        {
            await new Promise(resolve=>setTimeout(resolve, 1));
        }
        assert.equal(asked.length > before, true, 'asked for again');
        assert.deepEqual(run.run.reader.with(full, (/** @type {Uint8Array} */ body)=>
            [...body.subarray(0, 2)]), [file[2 * BLOCK], file[2 * BLOCK + 1]],
        'a body again, its bytes as they were');
    }
    finally
    {
        run.close();
    }
});

test('a bundle on this device with no engine loaded says a read waits, and answers it whole',
    async()=>{
        const { file, container } = await containerOf('SDZS');
        const { fetch } = recording(container);
        const run = await mounted(Object.assign(fetch, { now: ()=>assert.fail('read at once') }),
            { local: true, framesOf: async()=>null });
        try
        {
            assert.equal(run.divergences.length, 1);
            assert.match(run.divergences[0].detail, /no engine is loaded/);
            assert.equal(run.bundle.bringNow, undefined);
            const place = run.bundle.source.placeOf('game.dat');
            assert.equal(place.atOnce, false, 'a call parks for it');
            const got = Buffer.alloc(file.length);
            await readOf(run.bundle, 0, file.length, (bytes, at)=>got.set(bytes, at));
            assert.ok(got.equals(Buffer.from(file)));
            assert.deepEqual(run.losses, []);
        }
        finally
        {
            run.close();
        }
    });

test('a bundle on this device brings a block back before it answers, whatever packed it',
    async()=>{
        const { file, container } = await containerOf('SDZS');
        const { fetch } = recording(container);
        const now = (/** @type {number} */ offset, /** @type {Uint8Array} */ into)=>{
            into.set(container.subarray(offset, offset + into.length));
            return true;
        };
        const run = await mounted(Object.assign(fetch, { now }), { local: true });
        try
        {
            const place = run.bundle.source.placeOf('game.dat');
            assert.equal(place.atOnce, true, 'no call has to park for it');
            for (let block = 0; block < 4; block++)
            {
                const name = `${place.prefix}${place.firstBlock + block}`;
                run.run.reader.drop(`${place.space}/${name}`);
                assert.equal(run.bundle.bringNow(place.space, name), true);
                assert.deepEqual(run.run.reader.with(`${place.space}/${name}`,
                    (/** @type {Uint8Array} */ body)=>Buffer.from(body)),
                Buffer.from(file.subarray(block * BLOCK, (block + 1) * BLOCK)), `block ${block}`);
            }
            assert.equal(run.bundle.bringNow(place.space, `${place.prefix}nothing`), false);
            assert.equal(run.bundle.bringNow('elsewhere', `${place.prefix}0`), false);
            assert.deepEqual(run.losses, []);
        }
        finally
        {
            run.close();
        }
    });

test('a block on its way is brought at once all the same, and its request writes over no other',
    async()=>{
        const { file, container } = await containerOf('DDZSDDDD');
        const plain = fromBytes(container);
        let release = ()=>{};
        const held = new Promise(resolve=>{
            release = ()=>resolve(undefined);
        });
        let asked = 0;
        /** @type {import('../bundle-fetch.js').BundleFetch} */
        const fetch = async(offset, places, watch)=>{
            if (inBlocks(offset, container) && ++asked > 1)
            {
                await held;
            }
            await plain(offset, places, watch);
        };
        const now = (/** @type {number} */ offset, /** @type {Uint8Array} */ into)=>{
            into.set(container.subarray(offset, offset + into.length));
            return true;
        };
        const run = await mounted(Object.assign(fetch, { now }), { local: true, budget: 32 << 20 });
        try
        {
            // The first alone, the rest of its window behind it.
            await readOf(run.bundle, 0, 16);
            assert.equal(asked, 2);
            const place = run.bundle.source.placeOf('game.dat');
            const nameOf = (/** @type {number} */ block)=>
                `${place.prefix}${place.firstBlock + block}`;
            const bytesOf = (/** @type {number} */ block)=>run.run.reader.with(
                `${place.space}/${nameOf(block)}`,
                (/** @type {Uint8Array} */ body)=>Buffer.from(body));
            const plainOf = (/** @type {number} */ block)=>
                Buffer.from(file.subarray(block * BLOCK, (block + 1) * BLOCK));
            for (const block of [1, 2, 5])
            {
                assert.equal(run.bundle.bringNow(place.space, nameOf(block)), true,
                    `block ${block}`);
                assert.deepEqual(bytesOf(block), plainOf(block));
            }
            run.run.reader.coolNow(`${place.space}/${nameOf(1)}`);
            assert.equal(run.run.reader.look(`${place.space}/${nameOf(1)}`), 'hot',
                'it stays where the request writes yet');
            release();
            assert.deepEqual(await readOf(run.bundle, 0, file.length), file);
            const keeping = ()=>run.run.reader.figures().keeping;
            for (let looks = 0; keeping() > 0 && looks < 100; looks++)
            {
                await new Promise(resolve=>setTimeout(resolve, 20));
            }
            assert.equal(keeping(), 0, 'and no longer');
            assert.deepEqual([run.retries, run.losses], [[], []]);
        }
        finally
        {
            release();
            run.close();
        }
    });

test('a block the device does not answer is a loss, and a bundle to be waited for has none at once',
    async()=>{
        const { container } = await containerOf('SS');
        const failing = await mounted(Object.assign(recording(container).fetch, {
            now: ()=>{
                throw new Error('gone');
            } }), { local: true });
        const waited = await mounted(recording(container).fetch);
        try
        {
            const place = failing.bundle.source.placeOf('game.dat');
            assert.equal(failing.bundle.bringNow(place.space,
                `${place.prefix}${place.firstBlock}`), false);
            assert.match(failing.losses[0].detail, /not read again.*gone/);
            assert.equal(waited.bundle.bringNow, undefined);
            assert.notEqual(waited.bundle.source.placeOf('game.dat').atOnce, true);
        }
        finally
        {
            failing.close();
            waited.close();
        }
    });

test('a bundle fills from where the program read last, once it has read nothing for a second',
    async t=>{
        const { fakeOpfs } = await import('../layers/filesystem/internal/opfs.fixture.js');
        const { container, file } = await containerOf('S'.repeat(130), 65536);
        const home = await openRunCache({ store: fakeOpfs().root, sweepMs: Infinity });
        t.after(()=>home.close());
        const events = createEvents();
        const { asked, fetch } = recording(container);
        const filled = new Promise(resolve=>events.on('bundle-prefetch',
            (/** @type {any} */ payload)=>payload.resident === payload.blocks && resolve(payload)));
        const bundle = /** @type {any} */ (await mountBundle({ options: { bundle: { fetch,
            prefix: '' } }, home, events }));
        t.after(()=>bundle.stop());
        const inFile = (/** @type {number} */ offset)=>offset - Buffer.from(container)
            .indexOf(Buffer.from(file.subarray(0, 65536)));
        const before = asked.length;
        // The middle of three windows.
        await readOf(bundle, 70 * 65536, 1);
        const read = asked.length;
        assert.equal(read, before + 2, 'the read\'s own request and its window before it');
        await filled;
        const fills = asked.slice(read).map(one=>inFile(one.offset) / 65536);
        assert.ok(fills[0] > 70, `filled from block ${fills[0]} on`);
        assert.ok(fills.some(block=>block < 32), 'and round to the start');
        assert.deepEqual(await readOf(bundle, 0, 256), file.subarray(0, 256));
    });

// Doom 3 at 512 MB: every block of its bottle on this device the program read was made a
// body of the run's cache, hot 30 s beside the bytes ReadFile copied out of it - a cache
// peak of 173 MB in the machine's memory. Windows reads a file on the disk into the
// caller's buffer.
test('a program\'s read of a bottle on this device is read where it lies on the device: no body'
    + ' made, nothing fetched, nothing held after', async()=>{
    const { file, container } = await containerOf('SSSS');
    const { asked, fetch } = recording(container);
    /** @type {number[]} */
    const read = [];
    /** @type {any} */ (fetch).now = (/** @type {number} */ offset, /** @type {Uint8Array} */ into)=>{
        read.push(offset);
        into.set(container.subarray(offset, offset + into.length));
        return true;
    };
    const run = await mounted(fetch, { local: true });
    try
    {
        /** @type {Uint8Array[]} */
        const parts = [];
        assert.deepEqual(await readOf(run.bundle, 100, 3 * BLOCK, part=>parts.push(part)),
            file.subarray(100, 100 + 3 * BLOCK));
        assert.equal(asked.filter(({ offset })=>inBlocks(offset, container)).length, 0,
            'nothing fetched');
        assert.equal(read.length, 4, 'each block\'s part read from the device');
        assert.equal(parts.reduce((sum, part)=>sum + part.length, 0), 3 * BLOCK,
            'only the bytes asked for');
        const held = run.run.under('blocks/');
        assert.equal(held.bodies, 0, 'no body of a block made');
        assert.equal(run.run.reader.figures().holding ?? 0, 0, 'nothing held after the read');
    }
    finally
    {
        run.close();
    }
});

test('a compressed block of a bottle on this device is fetched into the run\'s cache as before,'
    + ' a stored one beside it read from the device', async()=>{
    const { file, container } = await containerOf('SZ');
    const { asked, fetch } = recording(container);
    /** @type {any} */ (fetch).now = (/** @type {number} */ offset, /** @type {Uint8Array} */ into)=>{
        into.set(container.subarray(offset, offset + into.length));
        return true;
    };
    const run = await mounted(fetch, { local: true });
    try
    {
        assert.deepEqual(await readOf(run.bundle, 0, file.length), file);
        assert.equal(asked.filter(({ offset })=>inBlocks(offset, container)).length, 1,
            'the zstd block alone fetched');
    }
    finally
    {
        run.close();
    }
});

// Only the network is not Windows: a block fetched goes to the device, and once a read
// reached its end it is not held hot beside the bytes the program has.
test('a block fetched from a server and read to its end is on the run\'s disk, not hot; read'
    + ' again it is not fetched again', async()=>{
    const { fakeOpfs } = await import('../layers/filesystem/internal/opfs.fixture.js');
    const { openRunFolder } = await import('../layers/filesystem/internal/run-folder.js');
    const { file, container } = await containerOf('SSSS');
    const { asked, fetch } = recording(container);
    const runFolder = await openRunFolder({ root: fakeOpfs().root });
    const run = await mounted(fetch, { home: await openRunCache({ budget: 4 << 20, runFolder }) });
    try
    {
        assert.deepEqual(await readOf(run.bundle, 0, file.length), file);
        const held = run.run.under('blocks/');
        assert.equal(held.bodies, 4, 'every block kept');
        assert.equal(held.hotBytes, 0, 'none of them hot');
        const fetched = asked.length;
        assert.deepEqual(await readOf(run.bundle, 0, file.length), file);
        assert.equal(asked.length, fetched, 'read again from the disk, not fetched');
    }
    finally
    {
        run.close();
    }
});

test('device ReadFile writes guest frames directly and falls back at protected pages', async t=>{
    const { file, container } = await containerOf('SS');
    const directory = await mkdtemp(join(tmpdir(), 'bottlify-device-'));
    const device = await openFile(join(directory, 'device.btl'), 'w+');
    t.after(async()=>{
        await device.close();
        await rm(directory, { recursive: true, force: true });
    });
    await device.writeFile(container);
    const fetch = fileFetcher(device);
    const now = fetch.now;
    assert.ok(now);
    const memory = await createMemory({ memory: { hot: 64 << 20 } });
    t.after(()=>memory.close());
    const cpu = createCorkHost({ engine, memoryBudget: testAccount(), run: memory,
        memorySize: 64 << 20, space: 2 ** 31, trapPort: 0x1234,
        entryVector: 0x7000, initialStack: 0x300000,
        cork: { hashSlots: 1 << 16, sliceMs: Infinity } });
    const base = 0x10000;
    const out = base + 0x8000;
    assert.ok(cpu.back(base, base + 0x10000));
    const regions = createRegionMap();
    regions.register({ name: 'arena', base, size: 0x40000, kind: RegionKind.ARENA,
        access: Access.READ_WRITE_EXECUTE });
    let charged = 0;
    const accessors = createAccessors({ regions, raw: /** @type {any} */ (cpu),
        charge: size=>{
            charged += size;
        } });
    /** @type {import('../layers/win32/kernel32/process-memory.js').PageState} */
    const pageState = (address, until, into)=>heap[PAGE_STATE](address, until, into);
    const guest = createGuest(accessors, 4,
        (address, length)=>accessibleSpan(pageState, address, length, 'direct') === length);
    const clock = createWriteClock({ take: cpu.takeWrites, epochs: ()=>[] }, testRun);
    const heap = createHeapFunctions(/** @type {any} */ ({ guest,
        arena: { base: 0x30000, size: 0x20000 }, watchWrites: clock.watch, back: cpu.back,
        regionAt: regions.find.bind(regions), pageAccess: cpu.pageAccess }));
    const open = { node: 'game.dat', position: 0, read: true };
    const handles = createHandleTable();
    const handle = handles.open('file', open);
    /** @type {number[]} */
    const held = [];
    let refuse = false;
    fetch.now = (offset, into)=>{
        held.push(run.run.under('blocks/').bodies);
        if (refuse)
        {
            refuse = false;
            return false;
        }
        return now(offset, into);
    };
    const run = await mounted(fetch, { local: true });
    try
    {
        let error = 0;
        const fns = createFileFunctions(/** @type {any} */ ({ guest, handles,
            setLastError: (/** @type {number} */ value)=>{ error = value; },
            ports: { offsetOf: ()=>0, completed: ()=>{} }, queueApc: ()=>{},
            files: { readInto: run.bundle.source.readInto } }));
        /** @param {number} address @param {number} length */
        const read = (address, length)=>{
            held.length = 0;
            open.position = 0;
            return fns.ReadFile.handler([handle, address, length, out, 0]);
        };
        const code = base + BLOCK;
        const runtime = cpu.cork();
        guest.setBytes(code, Uint8Array.of(0xb8, 1, 0, 0, 0, 0xf4));
        runtime.noteHot(code);
        assert.equal(await runtime.translatePending(), 1);
        assert.ok(runtime.holdsPage(code / BLOCK));
        charged = 0;
        assert.equal(read(code, file.length), 1);
        assert.equal(charged, file.length + 8, 'the bytes and both stores of the count');
        assert.equal(guest.u32(out), file.length);
        assert.deepEqual(guest.view(code, file.length), file);
        assert.equal(runtime.holdsPage(code / BLOCK), false);
        assert.deepEqual(held, [0, 0]);
        assert.equal(run.run.under('blocks/').bodies, 0);

        held.length = 0;
        open.position = 0;
        const natives = /** @type {any} */ (fns.CreateFileW).natives;
        assert.equal(natives.NtReadFile.handler([handle, 0, 0, 0, out, code, 16, 0, 0]), 0);
        assert.equal(guest.u32(out + 4), 16);
        assert.equal(fns._lread.handler([handle, code, 16]), 16);
        assert.deepEqual(guest.view(code, 16), file.subarray(16, 32));
        const overlapped = out + 64;
        assert.equal(fns.ReadFileEx.handler([handle, code, 16, overlapped, 1]), 1);
        assert.deepEqual(guest.view(code, 16), file.subarray(0, 16));
        guest.set32(out, code + BLOCK);
        guest.set32(out + 8, code);
        assert.equal(fns.ReadFileScatter.handler([handle, out, file.length, 0, overlapped]), 1);
        assert.deepEqual(guest.view(code, BLOCK), file.subarray(BLOCK));
        assert.deepEqual(guest.view(code + BLOCK, BLOCK), file.subarray(0, BLOCK));
        assert.deepEqual(held, [0, 0, 0, 0, 0]);

        const watched = heap.VirtualAlloc.handler([0x30000, 2 * BLOCK, 0x203000, 4]);
        assert.equal(watched, 0x30000);
        assert.equal(heap.ResetWriteWatch.handler([watched, 2 * BLOCK]), 0);
        assert.equal(read(watched + BLOCK, 32), 1);
        assert.deepEqual(held, [1]);
        guest.set32(out, 2);
        assert.equal(heap.GetWriteWatch.handler([0, watched, 2 * BLOCK, out + 8, out, out + 4]), 0);
        assert.equal(guest.u32(out), 1);
        assert.equal(guest.u32(out + 8), watched + BLOCK);

        const end = base + 0x10000;
        assert.throws(()=>read(end - 8, 16), /which no region holds/);
        assert.deepEqual(held, [1]);
        assert.equal(guest.u32(out), 0);
        assert.equal(open.position, 0);
        assert.equal(guest.u32(end - 8), 0);
        assert.equal(read(0, 16), 0);
        assert.equal(error, 998);
        assert.deepEqual(held, []);

        backDisjoint(cpu, end);
        assert.equal(guest.contiguous(end - 8, 16), null);
        assert.equal(read(end - 8, 16), 1);
        assert.deepEqual(held, [1]);
        assert.deepEqual(guest.view(end - 8, 16), file.subarray(0, 16));

        // A reserved page can share a physical frame with a committed one.
        const reserved = heap.VirtualAlloc.handler([0x40000, 2 * BLOCK, 0x2000, 4]);
        assert.equal(reserved, 0x40000);
        assert.equal(heap.VirtualAlloc.handler([reserved, BLOCK, 0x1000, 4]), reserved);
        const across = reserved + BLOCK - 8;
        assert.equal(read(across, 16), 1);
        assert.deepEqual(held, [1]);
        assert.equal(guest.u32(out), 16);
        assert.deepEqual(guest.view(across, 16), file.subarray(0, 16));
        for (const protection of [0x104, 2, 4])
        {
            assert.equal(heap.VirtualProtect.handler([reserved, BLOCK, protection, out]), 1);
            assert.equal(read(reserved, 16), 1);
            assert.deepEqual(held, [protection === 4 ? 0 : 1]);
        }

        let seed = 937;
        for (let i = 0; i < 16; i++)
        {
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            const size = 1 + seed % BLOCK;
            const at = code + seed % 113;
            for (const fallback of [false, true])
            {
                guest.fill(at, 0, size);
                refuse = fallback;
                charged = 0;
                assert.equal(read(at, size), 1);
                assert.equal(charged, size + 8);
                assert.deepEqual(held, fallback ? [0, 1] : [0]);
                assert.equal(guest.u32(out), size);
                assert.equal(open.position, size);
                assert.deepEqual(guest.view(at, size), file.subarray(0, size));
                assert.equal(run.run.under('blocks/').bodies, 0);
            }
        }

        // A short device read can overwrite code before reporting the failure.
        guest.setBytes(code, Uint8Array.of(0xb8, 2, 0, 0, 0, 0xf4));
        runtime.noteHot(code);
        assert.equal(await runtime.translatePending(), 1);
        assert.ok(runtime.holdsPage(code / BLOCK));
        await device.truncate(HEADER_SIZE + 2);
        assert.equal(read(code, 16), 0);
        assert.deepEqual(held, [0]);
        assert.equal(guest.u32(out), 0);
        assert.equal(guest.u8(code), file[0]);
        assert.equal(runtime.holdsPage(code / BLOCK), false);
    }
    finally
    {
        run.close();
    }
});
