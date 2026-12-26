/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { bytesPerCall } from '../../../../../tools/fixtures/allocation.mjs';

import { cacheSpace, createCacheModule } from './module.js';
import { grainsOf } from '@bottlify/cellar';

import { NoRoom, SETTLE_FRAMES, createReserve, createScratches, heldLine }
    from './scratch.js';
import { testCache } from './testing.fixture.js';
import { fullOfFrames } from '../../process/full-of-frames.fixture.js';

const MIB = 1 << 20;
/** A DirectDraw program's screen, 1024 by 768 at four bytes: what it blits every frame. */
const SCREEN = 1024 * 768 * 4;

test('a room is all the cache places for its length, and a hold of nothing is a room too',
    async()=>{
        const cache = await testCache();
        const scratches = createScratches(cache.space('scratch').hold);
        scratches.scratch('odd').bytes(4097);
        assert.equal(scratches.figures().heldBytes, grainsOf(4097));
        scratches.hold('none', 0);
        assert.equal(scratches.figures().heldBytes, grainsOf(4097) + grainsOf(1));
        cache.idle(1);
        assert.equal(cache.keeper.under('scratch/').placedBytes, scratches.figures().heldBytes,
            'what the scratches count is what the cache placed');
    });

test('a scratch reused call after call is held once in the run\'s cache, counted there', async()=>{
    const cache = await testCache();
    const scratches = createScratches(cache.space('scratch').hold);
    const blit = scratches.scratch('blit');
    const first = blit.bytes(SCREEN);
    assert.equal(first.length, SCREEN);
    assert.equal(first.byteOffset % grainsOf(1), 0, 'a room of the cache, at a grain of it');
    assert.ok(first.buffer instanceof SharedArrayBuffer, 'the cache\'s own memory');
    first.fill(0x5a);
    for (let frame = 0; frame < 100; frame++)
    {
        assert.equal(blit.bytes(SCREEN), first, 'the same view, nothing made');
    }
    // The keeper's sweep never takes a held room back, however long it waits.
    cache.idle(10 * 60_000);
    assert.equal(blit.bytes(SCREEN)[SCREEN - 1], 0x5a,
        'what was written stays while it did not grow');
    assert.deepEqual(scratches.figures(), { scratches: 1, holds: 0, held: 1,
        heldBytes: grainsOf(SCREEN), grows: 1, refused: 0,
        byName: { blit: { held: 1, bytes: grainsOf(SCREEN), most: grainsOf(SCREEN) } },
        spare: { rooms: 0, bytes: 0, asked: { blit: 1 }, taken: { blit: 1 } } });
    const under = cache.keeper.under('scratch/');
    assert.equal(under.bodies, 1);
    assert.equal(under.hotBytes, grainsOf(SCREEN), 'in the run\'s budget');
    // A shorter call is a view of the same room.
    const row = blit.bytes(640);
    assert.equal(row.buffer, first.buffer);
    assert.equal(row.byteOffset, first.byteOffset);
    assert.equal(row.length, 640);
    assert.equal(scratches.figures().grows, 1);
});

test('a scratch that grows holds the larger room, the smaller one spare for its name', async()=>{
    const cache = await testCache();
    const scratches = createScratches(cache.space('scratch').hold);
    const scratch = scratches.scratch('room');
    scratch.bytes(1000);
    scratch.bytes(70_000);
    assert.equal(scratches.figures().grows, 2);
    assert.equal(scratches.figures().heldBytes, grainsOf(70_000));
    cache.idle(1);
    const both = grainsOf(1000) + grainsOf(70_000);
    assert.deepEqual(cache.keeper.under('scratch/'), { bodies: 2, bytes: both, hotBytes: both,
        placedBytes: both });
    const other = scratches.scratch('room');
    other.bytes(1000, true).forEach(byte=>assert.equal(byte, 0));
    assert.deepEqual([scratches.figures().spare.taken.room, cache.keeper.under('scratch/').bodies],
        [2, 2], 'the cache is asked for no third');
    other.release();
    scratch.release();
    assert.equal(scratches.figures().held, 0);
    assert.equal(scratches.figures().heldBytes, 0);
    scratches.releaseAll();
    cache.idle(1);
    assert.equal(cache.keeper.under('scratch/').bodies, 0, 'the holder gone: the cache\'s again');
});

test('a room the cache has none for is refused, counted: no memory stands in for it', async()=>{
    // One segment of 1 MiB: a room larger than a segment has no block to take.
    const cache = await testCache({ budget: MIB, segmentBytes: MIB });
    const scratches = createScratches(cache.space('scratch').hold);
    const scratch = scratches.scratch('large');
    assert.throws(()=>scratch.bytes(2 * MIB), NoRoom);
    assert.deepEqual(scratches.figures(), { scratches: 1, holds: 0, held: 0, heldBytes: 0,
        grows: 1, refused: 1, byName: {},
        spare: { rooms: 0, bytes: 0, asked: { large: 1 }, taken: { large: 1 } } });
    // A room that fits is held once asked for.
    assert.equal(scratch.bytes(4096).buffer instanceof SharedArrayBuffer, true);
    assert.equal(scratches.figures().held, 1);
});

test('the rooms held are counted by the name they were asked under, until let go of',
    async()=>{
        const cache = await testCache();
        const scratches = createScratches(cache.space('scratch').hold);
        const levels = [scratches.hold('gl/level', 100), scratches.hold('gl/level', 5000)];
        scratches.hold('gl/buffer', 64);
        scratches.scratch('blit').bytes(10);
        assert.deepEqual(scratches.figures().byName, {
            'gl/level': { held: 2, bytes: grainsOf(100) + grainsOf(5000),
                most: grainsOf(100) + grainsOf(5000) },
            'gl/buffer': { held: 1, bytes: grainsOf(64), most: grainsOf(64) },
            blit: { held: 1, bytes: grainsOf(10), most: grainsOf(10) },
        });
        levels.forEach(held=>held.release());
        scratches.releaseAll();
        assert.deepEqual(scratches.figures().byName, {}, 'none held, none named');
    });

test('a scratch reused across calls makes nothing a call', async()=>{
    const cache = await testCache();
    const scratches = createScratches(cache.space('scratch').hold);
    const scratch = scratches.scratch('loop');
    scratch.bytes(SCREEN);
    /** @type {Uint8Array} */
    let view = new Uint8Array(0);
    assert.ok(await bytesPerCall(()=>{
        view = scratch.bytes(SCREEN);
    }) < 4);
    assert.equal(view.length, SCREEN);
    assert.equal(scratches.figures().grows, 1, 'the counter of grows stays put');
});

test('the cache layer hands out scratches and reports them; without a reader it is not built',
    async()=>{
        const cache = await testCache();
        const module = createCacheModule();
        const api = await module.create({ reader: cache.reader });
        const scratch = api.scratch('blit');
        scratch.bytes(SCREEN);
        const figures = /** @type {any} */ (module.diagnostics().metrics.scratch);
        assert.equal(figures.held, 1);
        assert.equal(figures.heldBytes, grainsOf(SCREEN));
        const mib = (grainsOf(SCREEN) / (1 << 20)).toFixed(2);
        assert.equal(module.diagnostics().metrics.heldByName,
            `blit 1: ${mib} MiB (most ${mib})`);
        assert.equal(cache.keeper.under('scratch/').hotBytes, grainsOf(SCREEN));
        // A process that goes lets go of what its layers still held.
        await module.dispose();
        cache.idle(1);
        assert.equal(cache.keeper.under('scratch/').bodies, 0);

        // A process always has a cache: nothing stands in for a missing one.
        const alone = createCacheModule();
        await assert.rejects(alone.create(null), /built without a reader/);
        await assert.rejects(alone.create({}), /built without a reader/);
        assert.equal(alone.diagnostics().status, 'created');
        assert.throws(()=>cacheSpace(/** @type {any} */ (null), 'tool'), /has no reader/);
    });

test('a hold is memory of its own length for an object\'s life: held in a block of the cache, '
    + 'zero though the block was used before, let go of once', async()=>{
    const cache = await testCache();
    const scratches = createScratches(cache.space('scratch').hold);
    // A block used and let go: the next holder of it finds what was left.
    const before = scratches.hold('resource', 70_000);
    before.bytes.fill(0xee);
    before.release();
    cache.idle(1);
    const held = scratches.hold('resource', 70_000);
    assert.equal(held.bytes.length, 70_000);
    assert.ok(held.bytes.buffer instanceof SharedArrayBuffer);
    assert.equal(held.bytes.byteOffset, before.bytes.byteOffset, 'the same block again');
    assert.ok(held.bytes.every(byte=>byte === 0), 'zero, as new memory is');
    const other = scratches.hold('resource', 70_000);
    assert.notEqual(other.bytes.byteOffset, held.bytes.byteOffset, 'two of one name, two holds');
    // The keeper's sweep never takes it, however long it waits.
    held.bytes.fill(5);
    cache.idle(10 * 60_000);
    assert.equal(held.bytes[69_999], 5);
    assert.deepEqual(scratches.figures(), { scratches: 0, holds: 3, held: 2,
        heldBytes: 2 * grainsOf(70_000), grows: 0, refused: 0,
        byName: { resource: { held: 2, bytes: 2 * grainsOf(70_000),
            most: 2 * grainsOf(70_000) } },
        spare: { rooms: 0, bytes: 0, asked: { resource: 3 }, taken: { resource: 2 } } });
    assert.equal(cache.keeper.under('scratch/').bodies, 2);
    held.release();
    held.release();
    assert.equal(scratches.figures().held, 1, 'let go of once');
    scratches.releaseAll();
    cache.idle(1);
    assert.equal(cache.keeper.under('scratch/').bodies, 0, 'the holder gone, nothing left');
    other.release();
    assert.equal(scratches.figures().held, 0);
});

test('a hold made anew at about its length is its own room again, zero, asking the cache nothing',
    async()=>{
        const cache = await testCache();
        let asked = 0;
        const hold = cache.space('scratch').hold;
        const scratches = createScratches((key, length, options)=>{
            asked++;
            return hold(key, length, options);
        });
        const held = scratches.hold('gl/buffer', 65_640);
        held.bytes.fill(7);
        const again = (/** @type {number} */ length)=>held.again?.(length) ?? null;
        const smaller = again(35_008);
        assert.ok(smaller);
        assert.equal(smaller.length, grainsOf(65_640));
        assert.equal(smaller.byteOffset, held.bytes.byteOffset, 'the same room');
        assert.ok(smaller.subarray(0, 35_008).every(byte=>byte === 0), 'zero, as a new store is');
        assert.equal(again(grainsOf(65_640))?.length, grainsOf(65_640), 'all of its room');
        assert.equal(again(grainsOf(65_640) + 1), null, 'more than it holds');
        assert.equal(again(1000), null, 'less than half of it: the room would be wasted');
        // One the caller writes whole next is not zeroed first; the one after it is.
        smaller.fill(9);
        assert.ok(held.again?.(40_000, 0, true)?.subarray(0, 40_000).every(byte=>byte === 9));
        assert.ok(again(40_000)?.subarray(0, 40_000).every(byte=>byte === 0));
        smaller.fill(9);
        assert.equal(asked, 1);
        assert.deepEqual(scratches.figures().byName, { 'gl/buffer': { held: 1,
            bytes: grainsOf(65_640), most: grainsOf(65_640) } });
        held.release();
        assert.equal(again(35_008), null, 'let go of: nothing to keep');
        assert.ok(scratches.hold('gl/buffer', 65_640, true).bytes.some(byte=>byte === 9),
            'the room as its last holder left it');
        assert.ok(scratches.hold('gl/buffer', 65_640).bytes.every(byte=>byte === 0));
    });

test('a hold with no room in the cache is refused, counted', async()=>{
    const cache = await testCache({ budget: MIB, segmentBytes: MIB });
    const scratches = createScratches(cache.space('scratch').hold);
    assert.throws(()=>scratches.hold('resource', 3 * MIB + 5), NoRoom);
    assert.deepEqual(scratches.figures(), { scratches: 0, holds: 1, held: 0, heldBytes: 0,
        grows: 0, refused: 1, byName: {},
        spare: { rooms: 0, bytes: 0, asked: { resource: 1 }, taken: { resource: 1 } } });
});

test('a hold that can do with less takes half as much, and half again, where there is no room for'
    + ' all, and is refused only where the least has none', ()=>{
    let room = 0;
    /** @type {number[]} */
    const asked = [];
    const rooms = createScratches((_, length, options)=>{
        asked.push(options?.urgent ? -length : length);
        return length <= room ? { bytes: new Uint8Array(length), release: ()=>{} } : null;
    });
    const row = 0x3000;
    /** @param {number} most  what the cache has */
    const taken = most=>{
        room = most;
        const held = rooms.hold('passing', 100 * row, true, row);
        assert.equal(held.bytes.length % row, 0);
        held.release();
        return held.bytes.length / row;
    };
    assert.equal(taken(Infinity), 100);
    assert.deepEqual(asked, [100 * row]);
    assert.deepEqual([taken(99 * row), taken(30 * row), taken(row)], [50, 25, 1]);
    asked.length = 0;
    assert.throws(()=>taken(row - 1), NoRoom);
    assert.ok(asked.filter(length=>length < 0).every(length=>length === -row),
        'only the least is waited for');
    assert.equal(rooms.figures().refused, 1);
    assert.equal(rooms.figures().held, 0);
});

test('standalone cache modules sharing a reader own separate holds until disposal', async()=>{
    const cache = await testCache();
    const first = createCacheModule();
    const second = createCacheModule();
    const left = await first.create({ reader: cache.reader });
    const right = await second.create({ reader: cache.reader });
    const a = left.space('work').hold('row', 80);
    assert.ok(a);
    a.bytes.fill(11);
    const b = right.space('work').hold('row', 80);
    assert.ok(b);
    b.bytes.fill(22);
    assert.equal(a.bytes[0], 11);
    await first.dispose();
    assert.equal(cache.keeper.under('scratch/').bodies, 1);
    assert.equal(b.bytes[0], 22);
    await second.dispose();
    assert.equal(cache.keeper.under('scratch/').bodies, 0);
});

test('a hold is room that must be had: the run\'s memory full of cold frames, they go to the '
    + 'page file for it', async()=>{
    const ram = await fullOfFrames();
    try
    {
        assert.equal(ram.run.pages.free(), 0, 'the RAM is the frames\'');
        assert.equal(ram.home.reader.reserve('plain', 64 * 1024, 0), null,
            'room asked plainly is refused');
        const api = await createCacheModule().create({ reader: ram.home.reader });
        const held = api.hold('gl/upload', 64 * 1024);
        assert.equal(held.bytes.length, 64 * 1024);
        assert.ok(ram.space.figures().pagesOut >= 1, 'cold frames went to the page file');
        held.release();
    }
    finally
    {
        ram.close();
    }
});

// A frame holds and lets go of the same rooms: the cache's name of a hold let go is taken
// again, not a string made for each hold.
test('a hold takes again the cache\'s name of a hold of its name let go', ()=>{
    /** @type {string[]} */
    const asked = [];
    const scratches = createScratches((key, size)=>{
        asked.push(key);
        return { bytes: new Uint8Array(size), release: ()=>{} };
    });
    const first = scratches.hold('frame', 64);
    const second = scratches.hold('frame', 64);
    assert.notEqual(asked[0], asked[1], 'two held at once, two names');
    first.release();
    second.release();
    for (let k = 0; k < 4; k++)
    {
        scratches.hold('frame', 64).release();
        scratches.hold('other', 64).release();
    }
    assert.deepEqual(new Set(asked.filter(key=>key.startsWith('frame/'))).size, 2);
    assert.equal(new Set(asked.filter(key=>key.startsWith('other/'))).size, 1);
    assert.equal(scratches.figures().holds, 10, 'every hold counted');
});

test('a store changing length within its room needs no new view', async()=>{
    const scratches = createScratches((key, size)=>({ bytes: new Uint8Array(size),
        release: ()=>{} }));
    const held = scratches.hold('gl/buffer', 4096);
    const again = /** @type {(length: number) => Uint8Array} */ (held.again);
    assert.equal(again.call(held, 4096), again.call(held, 4096), 'the same view');
    let size = 0;
    assert.ok(await bytesPerCall(()=>again.call(held, 3000 + (size++ & 1023))) < 8);
    assert.equal(again.call(held, 3000), again.call(held, 4096));
});

test('a scratch asked for a few lengths in turn answers the view of each, and none of a room let go',
    async()=>{
        const cache = await testCache();
        const scratches = createScratches(cache.space('scratch').hold);
        const rows = scratches.scratch('rows');
        const lengths = [4096, 100, 2000, 64, 4096, 700, 100];
        const first = lengths.map(length=>rows.bytes(length));
        first.forEach((view, k)=>assert.equal(view.length, lengths[k]));
        for (let frame = 0; frame < 20; frame++)
        {
            lengths.forEach((length, k)=>assert.equal(rows.bytes(length), first[k]));
        }
        // More lengths than are kept: each still the room's own first bytes.
        rows.bytes(4096).forEach((_, at, all)=>{
            all[at] = at;
        });
        for (let round = 0; round < 3; round++)
        {
            for (let length = 1; length <= 40; length++)
            {
                const view = rows.bytes(length);
                assert.equal(view.length, length);
                assert.equal(view[length - 1], length - 1);
            }
        }
        // Another room: the old one's views are another's bytes now.
        rows.bytes(1 << 20).fill(7);
        for (const length of lengths)
        {
            assert.ok(rows.bytes(length).every(byte=>byte === 7), `${length} of the room it has`);
        }
        rows.release();
        assert.ok(!first.includes(rows.bytes(100)));
    });

test('the rooms of holds let go serve the next of their name, the cache not asked: bounded in'
    + ' bytes and time, given back where the cache has no other room and as the holder goes',
async t=>{
    let now = 0;
    t.mock.method(performance, 'now', ()=>now);
    const cache = await testCache({ budget: 4 * MIB, segmentBytes: MIB });
    let asked = 0;
    const hold = cache.space('scratch').hold;
    const scratches = createScratches((key, length, options)=>{
        asked++;
        return hold(key, length, options);
    });
    const under = ()=>cache.keeper.under('scratch/').bodies;
    // Buffers defined anew at sizes of their own, as a program does each frame.
    let held = scratches.hold('gl/buffer', 30_000);
    for (let n = 0; n < 200; n++)
    {
        held.bytes.fill(7);
        held.release();
        held = scratches.hold('gl/buffer', 30_000 - n * 50);
        assert.equal(held.bytes.length, 30_000 - n * 50);
        assert.ok(held.bytes.every(byte=>byte === 0), 'zero, as any hold');
    }
    assert.equal(asked, 1);
    assert.deepEqual(scratches.figures().spare, { rooms: 0, bytes: 0, asked: { 'gl/buffer': 201 },
        taken: { 'gl/buffer': 1 } });
    // Another name's, one over twice as large, and one in use are not taken.
    held.release();
    const other = scratches.hold('gl/rgba', 30_000);
    const small = scratches.hold('gl/buffer', 5000);
    assert.equal(asked, 3);
    other.release();
    small.release();
    // Not past 2 MiB, the oldest first, and nothing over 256 KiB.
    const many = Array.from({ length: 12 }, ()=>scratches.hold('many', 200 * 1024));
    many.forEach(one=>one.release());
    scratches.hold('large', 300 * 1024).release();
    assert.ok(scratches.figures().spare.bytes <= 2 * MIB);
    assert.equal(scratches.figures().spare.rooms, under());
    // The cache full of holds: what is spare makes the room.
    const room = scratches.hold('all of it', 3 * MIB);
    assert.equal(scratches.figures().spare.rooms, 0);
    room.release();
    // Unused for two seconds: given back as the next is let go of.
    scratches.hold('gl/buffer', 5000).release();
    now += 3000;
    scratches.hold('gl/rgba', 5000).release();
    assert.equal(scratches.figures().spare.rooms, 1);
    scratches.hold('kept', 5000);
    scratches.releaseAll();
    const { spare, held: left } = scratches.figures();
    assert.deepEqual([under(), spare.rooms, left], [0, 0, 0]);
});

test('a hold takes another room under it and makes nothing, and one let go of reaches no room given'
    + ' to another', async()=>{
    const cache = await testCache({ budget: 4 * MIB, segmentBytes: MIB });
    let asked = 0;
    const hold = cache.space('scratch').hold;
    const scratches = createScratches((key, length, options)=>{
        asked++;
        return hold(key, length, options);
    });
    const held = scratches.hold('gl/buffer', 8192);
    // As a stream's store does each frame: a room too large for the small ones, then it again.
    let wrong = 0;
    const define = (/** @type {number} */ length)=>{
        const bytes = held.again?.(length) ?? held.refit?.(length);
        if (!bytes || bytes.length < length || bytes[0] !== 0 || bytes[length - 1] !== 0)
        {
            wrong++;
            return;
        }
        bytes[0] = bytes[length - 1] = 7;
    };
    const frame = ()=>{
        define(32);
        define(8192);
    };
    const made = await bytesPerCall(frame);
    assert.equal(wrong, 0);
    // The clock read at each room let go of, two a frame, is a number of 16 bytes at most.
    assert.ok(made < 48, `${made} bytes a frame`);
    assert.equal(asked, 2, 'the two rooms, each asked for once');
    assert.equal(scratches.figures().held, 1);
    held.release();
    const next = scratches.hold('gl/buffer', 8192);
    assert.equal(asked, 2, 'its room is another\'s now');
    next.bytes.fill(9);
    held.release();
    assert.equal(held.again?.(8192), null);
    assert.equal(held.refit?.(8192), null);
    assert.equal(scratches.figures().held, 1);
    assert.ok(next.bytes.every(byte=>byte === 9));
    // Refused, the hold keeps the room and the bytes it had.
    assert.throws(()=>next.refit?.(8 * MIB), { name: 'NoRoom' });
    assert.ok(next.bytes.every(byte=>byte === 9));
    assert.ok(next.again?.(8192, 0, true)?.subarray(0, 8192).every(byte=>byte === 9));
    scratches.releaseAll();
    assert.equal(cache.keeper.under('scratch/').bodies, 0);
});

test('several holders\' rooms are said by name together, with the most of each', async()=>{
    const cache = await testCache();
    const [one, other] = [1, 2].map(n=>createScratches(cache.space(`scratch${n}`).hold));
    const large = one.scratch('uniforms');
    large.bytes(3 << 20);
    large.release();
    large.bytes(1 << 20);
    other.scratch('uniforms').bytes(1 << 20);
    other.scratch('rows').bytes(1 << 19);
    const line = heldLine([one, other].map(rooms=>rooms.figures().byName));
    assert.equal(line, 'uniforms 2: 2.00 MiB (most 4.00); rows 1: 0.50 MiB (most 0.50)');
    assert.equal(heldLine([]), 'nothing');
});

test('a scratch far larger than its use of late is let go of as frames are shown, one in use not',
    async()=>{
        const cache = await testCache();
        const rooms = createScratches(cache.space('scratch').hold);
        const scratch = rooms.scratch('rows');
        /** @param {number} frames @param {(frame: number) => number} length  asked, 0 none */
        const play = (frames, length)=>{
            for (let frame = 0; frame < frames; frame++)
            {
                length(frame) && scratch.bytes(length(frame));
                scratch.shown();
            }
            return rooms.figures().heldBytes;
        };
        scratch.shown();
        scratch.bytes(1 << 20);
        assert.equal(play(SETTLE_FRAMES - 2, ()=>0), 1 << 20, 'kept through the window');
        assert.equal(play(SETTLE_FRAMES + 1, ()=>0), 0, 'gone after one with no use');
        // The largest level now and then among small ones keeps its room and asks for none.
        play(1, ()=>1 << 20);
        const { grows } = rooms.figures();
        assert.equal(play(6 * SETTLE_FRAMES, frame=>(frame % 50 === 0 ? 600_000 : 4096)), 1 << 20);
        assert.equal(rooms.figures().grows, grows);
        assert.equal(play(2 * SETTLE_FRAMES, ()=>4096), 4096, 'then of the small ones\' size');
        assert.equal(rooms.figures().grows, grows + 1);
    });

test('zeros are asked of the cache, which clears only what was used before: a new room is written'
    + ' by nobody, and one taken again is cleared here', ()=>{
    /** @type {(boolean | undefined)[]} */
    const asked = [];
    // What a room asked zero holds is the cache's word: nothing here may write it.
    const scratches = createScratches((key, length, options)=>{
        asked.push(options?.zero);
        return { bytes: new Uint8Array(new SharedArrayBuffer(length)).fill(9), release(){} };
    });
    const untouched = (/** @type {Uint8Array} */ bytes)=>bytes.every(byte=>byte === 9);
    const clean = (/** @type {Uint8Array} */ bytes)=>bytes.every(byte=>byte === 0);
    const ring = scratches.scratch('ring');
    assert.ok(untouched(ring.bytes(5000, true)));
    assert.ok(clean(ring.bytes(4000, true)), 'the same room, asked clean again');
    ring.bytes(9000);
    const first = scratches.hold('level', 5000);
    assert.ok(untouched(first.bytes));
    first.refit?.(6000);
    assert.ok(untouched(first.bytes.subarray(0, 6000)));
    assert.deepEqual(asked, [true, undefined, true, true]);
    first.release();
    // The last let go of is spare: had again, and cleared.
    assert.ok(clean(scratches.hold('level', 6000).bytes));
    scratches.hold('whole', 100, true);
    assert.deepEqual(asked.slice(4), [undefined]);
});

test('a room asked zero is asked zero at every step a refusal takes, the reserve\'s too', ()=>{
    /** @type {string[]} */
    const asks = [];
    let free = 0;
    /** @type {import('./scratch.js').Hold} */
    const hold = (key, length, options)=>{
        asks.push(`${key}${options?.urgent ? '!' : ''}${options?.zero ? '0' : ''}`);
        if (length > free)
        {
            return null;
        }
        free -= length;
        return { bytes: new Uint8Array(length), release: ()=>{
            free += length;
        } };
    };
    const reserve = createReserve(hold, 4096);
    const scratches = createScratches(hold, reserve);
    assert.throws(()=>scratches.scratch('none').bytes(1024, true), { name: 'NoRoom' });
    assert.deepEqual(asks, ['none/10', 'none/1!0']);
    free = 4096;
    reserve.keep();
    asks.length = 0;
    // The first place is the reserve's, the second a spare room's of another name.
    const first = scratches.hold('first', 4096);
    assert.deepEqual(asks, ['first/20', 'first/20']);
    first.release();
    asks.length = 0;
    scratches.scratch('second').bytes(4096, true);
    assert.deepEqual(asks, ['second/30', 'second/30']);
});

test('a room refused has the reserve\'s place before anyone is waited for, and the reserve is held'
    + ' again once there is room', ()=>{
    /** What is held, and what each ask was: `!` one that waits. */
    let free = 3 << 20;
    /** @type {string[]} */
    const asks = [];
    /** @type {import('./scratch.js').Hold} */
    const hold = (key, length, options)=>{
        asks.push(`${key}${options?.urgent ? '!' : ''}`);
        if (length > free)
        {
            return null;
        }
        free -= length;
        return { bytes: new Uint8Array(length), release: ()=>{
            free += length;
        } };
    };
    const reserve = createReserve(hold);
    const [one, other] = [createScratches(hold, reserve), createScratches(hold, reserve)];
    const large = one.scratch('large');
    large.bytes(2 << 20);
    assert.equal(free, 0, 'the reserve is held beside the first room');
    asks.length = 0;
    // Another holder of the thread's is refused: it is the reserve of both.
    const small = other.hold('small', 1 << 20);
    assert.deepEqual(asks, ['small/1', 'small/1'], 'asked again at once, and nobody waited for');
    assert.deepEqual(reserve.figures(), { given: 1, waits: 0, held: false });
    asks.length = 0;
    assert.throws(()=>other.scratch('none').bytes(1024), { name: 'NoRoom' });
    assert.deepEqual(asks, ['none/2', 'none/2!'], 'with none to give, others are waited for');
    large.release();
    asks.length = 0;
    assert.throws(()=>one.scratch('huge').bytes(4 << 20), { name: 'NoRoom' });
    reserve.keep();
    assert.equal(reserve.figures().held, true);
    assert.throws(()=>one.scratch('huge').bytes(4 << 20), { name: 'NoRoom' });
    assert.equal(reserve.figures().held, true, 'not given for what it has no place for');
    small.release();
    reserve.release();
    assert.equal(free, 3 << 20);
});

test('ten rooms refused in one frame are waited for once, and in a cache that stays full ever'
    + ' more seldom', ()=>{
    let time = 5000;
    let full = true;
    /** Whether a wait brings room. */
    let brings = false;
    let waits = 0;
    /** @type {import('./scratch.js').Hold} */
    const hold = (_key, length, options)=>{
        if (options?.urgent)
        {
            // As long as Cellar's wait for others' room.
            waits++;
            time += 1000;
        }
        return full && !(options?.urgent && brings) ? null
            : { bytes: new Uint8Array(length), release: ()=>{} };
    };
    const reserve = createReserve(hold, 1 << 20, ()=>time);
    const holders = [createScratches(hold, reserve), createScratches(hold, reserve)];
    let made = 0;
    /** Ten rooms asked for by the thread's holders in turn, refused or not. */
    const frame = ()=>{
        let refused = 0;
        for (let k = 0; k < 10; k++)
        {
            try
            {
                holders[k % 2].scratch(`room${++made}`).bytes(512);
            }
            catch (e){
                assert.equal(/** @type {Error} */ (e).name, 'NoRoom');
                refused++;
            }
        }
        return refused;
    };
    assert.deepEqual([frame(), waits], [10, 1]);
    // Each wait for nothing doubles the time to the next, up to sixteen seconds.
    let expected = 1;
    for (const pause of [1000, 2000, 4000, 8000, 16000, 16000])
    {
        time += pause - 1;
        reserve.keep();
        assert.deepEqual([frame(), waits], [10, expected], `before ${pause}`);
        time += 1;
        assert.deepEqual([frame(), waits], [10, ++expected], `after ${pause}`);
    }
    // A wait that brings room, or a reserve found with none, is the end of that.
    time += 16000;
    brings = true;
    assert.deepEqual([frame(), waits], [0, 17], 'each of ten waited for, and had');
    brings = false;
    assert.deepEqual([frame(), waits], [10, 18], 'the next wait at once');
    time += 1000;
    assert.deepEqual([frame(), waits], [10, 19], 'and the one after it a second later');
    full = false;
    assert.deepEqual([frame(), waits], [0, 19], 'room there is asked for at once');
    reserve.keep();
    full = true;
    assert.deepEqual([frame(), waits], [10, 20], 'a reserve found: a wait at once');
    assert.match(reserve.line(), /, 10 waits for nothing/);
    // With no reserve, as on the program's own thread, each is waited for as before.
    full = true;
    const alone = createScratches(hold);
    for (const name of ['one', 'two'])
    {
        assert.throws(()=>alone.scratch(name).bytes(512), { name: 'NoRoom' });
    }
    assert.equal(waits, 22);
});

test('holds let go of in any order, twice and all at once hold just what is left, each its own'
    + ' room', ()=>{
    let seed = 11;
    const below = (/** @type {number} */ n)=>{
        seed = Math.imul(seed, 1664525) + 1013904223 >>> 0;
        return Math.floor(seed / 2 ** 32 * n);
    };
    let out = 0;
    const rooms = createScratches((_key, length)=>{
        out++;
        return { bytes: new Uint8Array(length), release: ()=>{
            out--;
        } };
    });
    /** @type {{ hold: any, mark: number }[]} */
    let model = [];
    /** @type {any[]} */
    const gone = [];
    for (let step = 1; step <= 4000; step++)
    {
        const at = below(model.length);
        if (model.length === 0 || below(20) < 11 && model.length < 40)
        {
            const length = [100, 3000, 4096, 5000][below(4)];
            const hold = rooms.hold(`n${below(3)}`, length);
            assert.equal(hold.bytes.length, length);
            assert.ok(hold.bytes.every((/** @type {number} */ byte)=>byte === 0), 'zero');
            hold.bytes.fill(1 + step % 255);
            model.push({ hold, mark: 1 + step % 255 });
        }
        else if (step % 1000 === 0)
        {
            rooms.releaseAll();
            assert.equal(out, 0, 'no room held, nor spare');
            gone.push(...model.map(({ hold })=>hold));
            model = [];
        }
        else
        {
            const [{ hold }] = model.splice(at, 1);
            hold.release();
            gone.push(hold);
            // One let go of long ago reaches no room another has now.
            const before = gone[below(gone.length)];
            before.release();
            assert.deepEqual([before.again(8), before.refit(8)], [null, null]);
        }
        assert.equal(rooms.figures().held, model.length, `step ${step}`);
        assert.ok(model.every(({ hold, mark })=>hold.bytes.every((/** @type {number} */ byte)=>
            byte === mark)), `step ${step}: each holds its own`);
    }
});
