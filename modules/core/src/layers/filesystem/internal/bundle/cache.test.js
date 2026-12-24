/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reserveFlags } from '@bottlify/cellar';
import { setTimeout as sleep } from 'node:timers/promises';
import { createBlockCache, resolveBlockStore } from './cache.js';
import { BLOCK_DIRECTORY, blockCacheName, blockPrefixOf } from './saved.js';
import { bundleResidency, savedBlocks } from '../../../../bundle-saved.js';
import { fakeOpfs } from '../opfs.fixture.js';
import { openRunCache } from '../../../../process/run-cache.js';
import { STORE_FOLDER } from '../../../cache/store.js';
import { STORE_SPACE } from '../../../cpu/internal/store-relay.js';
import { buffersListed, watchBuffers } from '../../../../system/buffers.js';
import { putBlock } from './cache.fixture.js';


const BLOCK = 4096;
const NAME = blockCacheName('game', '0011aabb');

/** Block `index`'s bytes: its index in the first word, then a byte of it. @param {number} index */
const blockOf = index=>{
    const bytes = new Uint8Array(BLOCK).fill(index * 7 & 0xff);
    new DataView(bytes.buffer).setUint32(0, index, true);
    return bytes;
};

/**
 * A run: its cache on the origin's store `root` (none: memory alone), and the
 * bundle's blocks in it. `close` ends both, as a run's end does.
 *
 * @param {any} root
 * @param {{ budget?: number, kept?: boolean, hotMost?: Record<string, number>, now?: () => number,
 *     onFull?: (reason: string) => void, onLoss?: (detail: string) => void }} [options]
 */
const open = async(root, { budget = 16 << 20, kept = true, ...options } = {})=>{
    const run = await openRunCache({ budget, store: root, ...options });
    const cache = createBlockCache({ cache: run, kept, name: NAME, blockCount: 64 });
    const { close } = cache;
    return Object.assign(cache, { run, close(){
        close();
        run.close();
    } });
};

/** A block as the cache reads it, copied out of its `with`. @param {any} cache @param {number} index */
const readOf = (cache, index)=>cache.with(index, (/** @type {Uint8Array} */ body)=>body.slice());

test('the blocks one run fetched are read by the next without a fetch', async()=>{
    const origin = fakeOpfs();
    const first = await open(origin.root);
    assert.equal(first.backed, true);
    for (let index = 0; index < 10; index++)
    {
        assert.equal(await putBlock(first, index, blockOf(index)), true);
    }
    first.close();

    const second = await open(origin.root);
    assert.equal(second.diagnostics().resident, 10);
    for (let index = 0; index < 10; index++)
    {
        assert.equal(second.has(index), true, `block ${index} is here`);
        assert.deepEqual(readOf(second, index), blockOf(index), `block ${index} as it was put`);
    }
    assert.equal(second.has(10), false, 'and nothing it never put');
    assert.equal(readOf(second, 10), undefined);
    second.close();
});

test('a block pushed out for room goes to the disk and comes back at its read', async()=>{
    // Room for four blocks in memory, twelve put: the oldest go to the disk
    // as each new one needs room, and a read brings any of them back at once.
    const origin = fakeOpfs();
    const cache = await open(origin.root, { budget: 4 * BLOCK });
    for (let index = 0; index < 12; index++)
    {
        await putBlock(cache, index, blockOf(index));
    }
    const cellar = cache.run.figures();
    assert.ok(cellar.hot <= 4 && cellar.cold >= 8, `${cellar.hot} hot, ${cellar.cold} cold`);
    assert.ok(cellar.segmentBytes <= 4 * BLOCK, 'under its budget');
    for (const index of [0, 11, 3, 7, 1])
    {
        assert.equal(cache.has(index), true);
        assert.deepEqual(readOf(cache, index), blockOf(index), `block ${index} back from the disk`);
    }
    assert.ok(cache.run.figures().raised >= 4, 'read back from the disk, not kept');
    cache.close();
});

test('a bound a run names for one space holds for it and leaves the others theirs', async()=>{
    const cache = await open(fakeOpfs().root, { hotMost: { texels: 2 * BLOCK } });
    for (let index = 0; index < 4; index++)
    {
        assert.ok(cache.run.reader.put(`texels/1/${index}`, blockOf(index),
            reserveFlags({ onlyCopy: true, disk: 'run' })));
    }
    const { hotMost } = cache.run.figures();
    assert.equal(hotMost['texels/'].hotBytes, 2 * BLOCK);
    assert.equal(hotMost['blocks/'].most, 32 << 20, 'the blocks\' own');
    assert.deepEqual(cache.run.reader.with('texels/1/0', (/** @type {Uint8Array} */ body)=>
        body.slice(), { wait: true }), blockOf(0), 'back from the disk as it was');
    cache.close();
    const named = await open(fakeOpfs().root, { hotMost: { [STORE_SPACE]: BLOCK } });
    assert.equal(named.run.figures().hotMost[`${STORE_SPACE}/`].most, BLOCK, 'by its real name');
    named.close();
    for (const [space, most] of /** @type {const} */ ([['records', BLOCK], ['texels', 0]]))
    {
        await assert.rejects(open(fakeOpfs().root, { hotMost: { [space]: most } }),
            /cache\.hotMost/);
    }
});

test('the blocks used last stay in memory, so many of them, and any other is read back', async()=>{
    const origin = fakeOpfs();
    // A read's time is a number of milliseconds: each use one of its own.
    let ms = 0;
    const cache = await open(origin.root, { hotMost: { blocks: 3 * BLOCK }, now: ()=>ms++ });
    const hot = ()=>Array.from({ length: 10 }, (_, index)=>index).filter(index=>cache.hot(index));
    for (let index = 0; index < 10; index++)
    {
        assert.equal(await putBlock(cache, index, blockOf(index)), true);
    }
    assert.deepEqual(hot(), [7, 8, 9]);
    readOf(cache, 7);
    assert.deepEqual(readOf(cache, 2), blockOf(2), 'read back as it was put');
    assert.deepEqual(hot(), [2, 7, 9], 'the one used longest ago left');
    cache.readThrough(7);
    readOf(cache, 4);
    assert.deepEqual(hot(), [2, 4, 9], 'one read through is not among those that stay');
    assert.equal(cache.with(9, ()=>{
        readOf(cache, 5);
        return cache.hot(9);
    }), true, 'one being read stays');
    cache.close();
});

test('a block idle 30 s goes to the disk, its memory let go', async()=>{
    const origin = fakeOpfs();
    const clock = { ms: 0 };
    const cache = await open(origin.root, { now: ()=>clock.ms });
    for (let index = 0; index < 4; index++)
    {
        await putBlock(cache, index, blockOf(index));
    }
    clock.ms = 31_000;
    // The run's cache looks once a second.
    while (cache.diagnostics().hotBytes > 0)
    {
        await sleep(50);
    }
    assert.equal(cache.diagnostics().resident, 4);
    assert.deepEqual(readOf(cache, 2), blockOf(2), 'read back from the disk');
    cache.close();
});

// Let go of for room with nothing kept, a block was fetched again each time it was read
// again: three times its bundle, a start read in a cache a third its size.
test('with no store a block idle or pushed out goes to the run\'s own disk, kept for no later'
    + ' run; with no disk it leaves only for room, and is fetched again', async()=>{
    const clock = { ms: 0 };
    const origin = fakeOpfs();
    const cache = await open(origin.root, { kept: false, budget: 4 * BLOCK,
        now: ()=>clock.ms });
    try
    {
        assert.equal(cache.backed, false);
        assert.equal(cache.reason, 'no store');
        await putBlock(cache, 0, blockOf(0));
        await putBlock(cache, 1, blockOf(1));
        const first = `${BLOCK_DIRECTORY}/${cache.prefix}0`;
        clock.ms = 11_000;
        // The run's cache looks once a second.
        for (let looks = 0; cache.diagnostics().hotBytes > 0 && looks < 200; looks++)
        {
            await sleep(50);
        }
        assert.equal(cache.run.reader.look(first), 'cold', 'idle, its memory let go');
        assert.deepEqual(readOf(cache, 0), blockOf(0), 'read back, nothing fetched');
        for (let index = 2; index < 6; index++)
        {
            await putBlock(cache, index, blockOf(index));
        }
        assert.equal(cache.run.reader.look(first), 'cold',
            'pushed out for room, the least recently read first, to the disk');
        assert.deepEqual(readOf(cache, 0), blockOf(0), 'read back from there, nothing fetched');
        assert.deepEqual(cache.order(), [], 'nothing remembered for a next run');
    }
    finally
    {
        cache.close();
    }
    const next = await open(origin.root, { kept: false });
    const alone = await open(null, { kept: false, budget: 4 * BLOCK, now: ()=>clock.ms });
    try
    {
        assert.equal(next.has(0), false, 'and nothing of it there for the next');
        await putBlock(alone, 0, blockOf(0));
        clock.ms += 3_600_000;
        await sleep(1200);
        assert.equal(alone.hot(0), true, 'with no disk, an hour idle and still in memory');
        for (let index = 0; index < 6; index++)
        {
            await putBlock(alone, index, blockOf(index));
        }
        assert.equal(alone.has(0), false, 'with no disk, let go of');
        assert.equal(readOf(alone, 0), undefined, 'a read misses it');
        assert.equal(await putBlock(alone, 0, blockOf(0)), true, 'fetched again');
        assert.deepEqual(readOf(alone, 0), blockOf(0));
    }
    finally
    {
        next.close();
        alone.close();
    }
});

test('a store out of room says so once; what it could not take is fetched again', async()=>{
    // The origin holds four blocks and the index; the cache's memory four
    // more: twenty put, the rest of them nowhere.
    const origin = fakeOpfs({ quota: 4 * BLOCK + 2048 });
    /** @type {string[]} */
    const told = [];
    const cache = await open(origin.root, { budget: 4 * BLOCK,
        onFull: reason=>told.push(reason) });
    for (let index = 0; index < 20; index++)
    {
        await putBlock(cache, index, blockOf(index));
    }
    assert.equal(told.length, 1, 'said once');
    assert.equal(cache.full(), told[0]);
    assert.equal(cache.diagnostics().full, cache.full());
    let here = 0;
    for (let index = 0; index < 20; index++)
    {
        const read = readOf(cache, index);
        assert.equal(read === undefined, !cache.has(index), `block ${index}: here is readable`);
        if (read !== undefined)
        {
            here++;
            assert.deepEqual(read, blockOf(index), `block ${index}, never another's bytes`);
        }
    }
    assert.ok(here >= 4 && here < 20, `${here} of 20 kept`);
    assert.ok(origin.used() <= 4 * BLOCK + 2048);
    cache.close();
});

test('what a run fetched last is on the disk within seconds, though it never closes', async()=>{
    // A run killed (a tab closed, a tool's exit) closes nothing: a batch that
    // landed just after a save is saved when the next one is due all the same.
    const origin = fakeOpfs();
    const cache = await open(origin.root);
    await putBlock(cache, 0, blockOf(0));
    await cache.persist();
    // Put while the first one's save is made, a part at a time: the next save's.
    await putBlock(cache, 1, blockOf(1));
    await cache.persist();
    const saved = async()=>[...(await savedBlocks(origin.root, NAME))?.bodies.keys() ?? []]
        .filter(name=>name !== 'order').sort();
    // Due two seconds after the first save's end; looked at for five.
    for (let look = 0; look < 50 && (await saved()).length < 2; look++)
    {
        await sleep(100);
    }
    assert.deepEqual(await saved(), ['0', '1']);
    cache.close();
});

test('another run holding the store: blocks are kept for this run alone, and it says why',
    async()=>{
        const origin = fakeOpfs();
        const first = await open(origin.root);
        const second = await open(origin.root, { onLoss: ()=>{} });
        assert.equal(second.backed, false);
        assert.match(String(second.reason), /keeps nothing for the next run/);
        assert.match(String(second.run.figures().storeLost), /in use/);
        assert.equal(await putBlock(second, 3, blockOf(3)), true);
        assert.deepEqual(readOf(second, 3), blockOf(3));
        second.close();
        first.close();
    });

test('the order of a run\'s first reads is the next run\'s', async()=>{
    const origin = fakeOpfs();
    const first = await open(origin.root);
    for (const index of [5, 3, 9, 3])
    {
        first.demanded(index);
    }
    await first.persist();
    first.close();
    const second = await open(origin.root);
    assert.deepEqual(second.order(), [5, 3, 9]);
    second.demanded(1);
    second.close();
    const third = await open(origin.root);
    assert.deepEqual(third.order(), [1, 5, 3, 9], 'this run\'s first, then what the last reached');
    third.close();
});

test('what a keeper saved is read without opening anything for writing', async()=>{
    // Cellar's own keeper writes the index read here: a layout of Cellar's
    // that changed is caught by this test, not by a page that finds nothing.
    const origin = fakeOpfs();
    const cache = await open(origin.root);
    for (const index of [0, 4, 7])
    {
        await putBlock(cache, index, blockOf(index));
    }
    // Another bundle's block in the same store.
    cache.run.reader.put(`${blockPrefixOf('other-00000000')}0`, blockOf(1));
    cache.close();
    const saved = await savedBlocks(origin.root, NAME);
    assert.ok(saved);
    assert.deepEqual([...saved.bodies.keys()].sort(), ['0', '4', '7']);
    for (const index of [0, 4, 7])
    {
        const body = /** @type {any} */ (saved.bodies.get(String(index)));
        assert.deepEqual(new Uint8Array(await saved.slice(body).arrayBuffer()), blockOf(index));
    }
    assert.equal(await savedBlocks(fakeOpfs().root, NAME), null, 'no store yet');
});

test('a saved index the origin refuses to open is not a miss: the refusal comes through', async()=>{
    const refused = new DOMException('the origin is not allowed', 'SecurityError');
    const root = { getDirectoryHandle: async()=>{
        throw refused;
    } };
    await assert.rejects(savedBlocks(root, NAME), refused);
    const folder = { getFileHandle: async()=>{
        throw new DOMException('held elsewhere', 'NoModificationAllowedError');
    } };
    await assert.rejects(savedBlocks({ getDirectoryHandle: async()=>folder }, NAME),
        { name: 'NoModificationAllowedError' }, 'a file of it refused, too');
});

test('what of a bundle is here is read off the store\'s index, the seed aside', async()=>{
    // Blocks 0, 1, 2, 30 and the last are put; the last two are the
    // translation seed.
    const blockCount = 64;
    const bundle = {
        fingerprint: '0011aabb',
        blockCount,
        block: ()=>({ packed: 1000, codec: 1, length: BLOCK }),
        translations: { firstBlock: blockCount - 2, blocks: 2 },
    };
    const origin = fakeOpfs();
    const cache = await open(origin.root);
    for (const index of [0, 1, 2, 30, blockCount - 1])
    {
        await putBlock(cache, index, blockOf(index));
    }
    cache.close();
    const residency = ()=>bundleResidency({ root: origin.root, id: 'game', bundle });
    assert.deepEqual(await residency(), { blocks: blockCount - 2, resident: 4,
        bytes: (blockCount - 2) * 1000, residentBytes: 4000 });
    const pack = /** @type {any} */ (origin.node(`${STORE_FOLDER}/pack-0`));
    // The last two bodies of the pack, block 30 and the seed's, cut short.
    pack.data = pack.data.slice(0, pack.data.length - BLOCK - 1);
    assert.equal((await residency()).resident, 3, 'a block past its pack\'s end is not here');
    assert.equal((await bundleResidency({ root: fakeOpfs().root, id: 'game', bundle })).resident,
        0, 'no store yet');
});

test('a bundle keeps its blocks in the run\'s cache, or in memory alone; a directory of its own '
    + 'is refused', ()=>{
    assert.equal(resolveBlockStore(undefined), true);
    assert.equal(resolveBlockStore('local'), true);
    assert.equal(resolveBlockStore(null), false);
    assert.throws(()=>resolveBlockStore(fakeOpfs().root), /pageFile: \{ root \}/);
});

test('one memory of the run\'s cache holds the blocks and its bodies while buffers are watched',
    async()=>{
        const stop = watchBuffers('test');
        try
        {
            const cache = await open(null, { budget: 4 << 20 });
            for (let index = 0; index < 4; index++)
            {
                await putBlock(cache, index, blockOf(index));
            }
            const listed = buffersListed();
            assert.deepEqual(listed.filter(one=>!one.named).map(one=>one.site), [],
                'none unnamed');
            assert.deepEqual(listed.filter(one=>/block cache/.test(one.purpose)), [],
                'no keeper of the blocks\' own');
            const memories = listed.filter(one=>/^run cache\b/.test(one.purpose));
            assert.ok(memories.length === 1 && memories[0].layer === 'cellar'
                && /blocks/.test(memories[0].purpose), JSON.stringify(listed));
            cache.close();
            assert.equal(buffersListed().filter(one=>/^run cache\b/.test(one.purpose)).length, 0,
                'none listed by a closed run');
        }
        finally
        {
            stop();
        }
    });

test('a block a read waits on is asked as room that must be had: the run\'s cache refusing it'
    + ' even so says why, and keeps nothing of it anywhere', async()=>{
    // Doom 3's demo under 2 GiB: the account full, every block of its pak refused.
    const { testAccount } = await import('../../../cpu/testing.fixture.js');
    const { NoRoom, openAccount } = await import('@bottlify/cellar');
    const account = testAccount({ machineMemory: 32 << 20 });
    const run = await openRunCache({ account: account.machine });
    const cache = createBlockCache({ cache: run, kept: false, name: NAME, blockCount: 8 });
    try
    {
        const guest = openAccount(account.machine);
        const { limit, used } = guest.figures();
        assert.equal(guest.take(/** @type {number} */ (limit) - used, 'guest'), true,
            'the machine full');
        assert.equal(await putBlock(cache, 1, blockOf(1)), false,
            'one fetched ahead of any read: no room, passed over');
        assert.throws(()=>putBlock(cache, 2, blockOf(2), true),
            (/** @type {any} */ e)=>e instanceof NoRoom && e.reason === 'nothing',
            'one a read waits on: refused, saying why');
        assert.deepEqual([1, 2].map(index=>cache.has(index)), [false, false],
            'neither is here');
        assert.equal(cache.with(2, ()=>true), undefined, 'nor read from anywhere');
    }
    finally
    {
        cache.close();
        run.close();
    }
});

test('a guest grow has the room the bundle\'s blocks can give though a block in each segment'
    + ' is still being fetched', async()=>{
    // Doom 3 at 512 MiB: a guest grow of 832 KiB refused with ~100 MiB of blocks in the
    // cache, its read-ahead's rooms waiting on the network.
    const { testAccount } = await import('../../../cpu/testing.fixture.js');
    const { createMemory, openAccount } = await import('@bottlify/cellar');
    const MIB = 1 << 20;
    const LARGE = 256 * 1024;
    const account = testAccount({ machineMemory: 64 * MIB });
    // The cache in the run's memory, as a run opens it: its segments hold pages as
    // their bodies reach them, so one can be held to fewer.
    const memory = await createMemory({ memory: { hot: 128 * MIB } });
    const run = await openRunCache({ account: account.machine, store: fakeOpfs().root,
        memory: memory.arena, pages: memory.pages, hotMost: { blocks: 1024 * MIB } });
    const cache = createBlockCache({ cache: run, kept: false, name: NAME, blockCount: 4096 });
    try
    {
        const machine = openAccount(account.machine);
        assert.equal(machine.take(16 * MIB, 'guest'), true);
        let committed = 0;
        for (let index = 0; index < 400; index++)
        {
            // One block in 32 (8 MiB) reserved and not written yet, as a fetch in flight.
            if (index % 32 === 0)
            {
                assert.notEqual(cache.room(index, LARGE), null);
            }
            else if (putBlock(cache, index, new Uint8Array(LARGE).fill(index & 0xff)))
            {
                committed++;
            }
        }
        const { kinds } = machine.figures();
        assert.equal(machine.fits(MIB), false, 'the machine full');
        assert.ok(kinds.cache.bytes >= 32 * MIB && committed > 300,
            `blocks that may go to the disk: ${kinds.cache.bytes} bytes of cache`);
        const guest = openAccount(account.machine, { room: run.room });
        assert.equal(guest.take(MIB, 'guest'), true, 'the grow has its room');
    }
    finally
    {
        cache.close();
        run.close();
        memory.close();
    }
});

test('a block wait ends at commit or abandonment and never waits on an absent name',
    { timeout: 5000 }, async t=>{
        const cache = await open(null);
        t.after(()=>cache.close());
        const room = cache.room(1, BLOCK);
        assert.ok(room);
        const first = cache.made(1);
        room.set(blockOf(1));
        assert.ok(cache.commit(1));
        assert.equal(await first, 'hot');
        assert.equal(await cache.made(2), null);
        assert.ok(cache.room(2, BLOCK));
        const second = cache.made(2);
        cache.abandon(2);
        assert.equal(await second, null);
        assert.ok(cache.room(2, BLOCK));
        assert.ok(cache.commit(2));
        assert.equal(await cache.made(2), 'hot');
    });
