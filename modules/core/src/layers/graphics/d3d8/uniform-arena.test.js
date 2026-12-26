/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of a frame's uniform arena held in the run's cache
 * (`createUniformArena`): seeded frames whose draws take blocks of every size,
 * some past what the arena holds so that it grows mid-frame, recorded two at a
 * time as a device keeps a frame in flight while it records the next, and
 * "replayed" only after the next has been taken from: every block must read at
 * replay what its draw wrote, whether the arena's memory is a roomy run's
 * cache (the names a root on the run's thread holds, `ownedSpace`) or a
 * cramped one whose blocks come back full of what an earlier holder left
 * there, and the cache must hold nothing of it once the arenas are let go of.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createUniformArena } from './render.js';
import { SETTLE_FRAMES, createScratches } from '../../cache/scratch.js';
import { openRunCache } from '../../../process/run-cache.js';
import { ownedSpace } from '../../cache/module.js';
import { testCache } from '../../cache/testing.fixture.js';

/** @param {number} seed @returns {() => number} 0 up to 2^32 */
function random(seed){
    let state = seed >>> 0 || 1;
    return ()=>{
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return state >>> 0;
    };
}

/**
 * One seeded run: what every block read at its frame's replay, in order.
 *
 * @param {number} seed @param {'thread' | 'small'} where  the arenas' memory: names of the
 *     run's cache an owner on this thread holds, or a cache too small for all of it whose
 *     blocks come back full of what an earlier holder left there
 * @param {{ shared?: boolean }} [options]  `shared`: every arena's memory one scratch of the
 *     device - what the arena must not be - which the gate must see
 */
async function run(seed, where, { shared = false } = {}){
    const next = random(seed);
    const runCache = where === 'thread' ? await openRunCache({ budget: 64 << 20 }) : null;
    const owner = runCache ? ownedSpace(runCache.reader, runCache.own('rooms')) : null;
    /** @type {import('../../cache/scratch.js').Hold} */
    let hold = owner ? owner.space.hold : ()=>null;
    /** Other holders taking the room let go of meanwhile, as a run's do. */
    let others = ()=>{};
    if (where === 'small')
    {
        const small = await testCache({ budget: 256 << 10, segmentBytes: 128 << 10 });
        const space = small.space('scratch');
        hold = (key, length)=>{
            const got = space.hold(key, length);
            got?.bytes.fill(0xcd);
            return got;
        };
        let other = 0;
        others = ()=>{
            small.keeper.sweep();
            const taken = [];
            for (let size = 1024; size <= 16384; size *= 2)
            {
                const got = hold(`other/${++other}`, size);
                if (got)
                {
                    taken.push(got);
                }
            }
            taken.forEach(got=>got.release());
        };
    }
    const rooms = createScratches(hold);
    const one = rooms.scratch('d3d/uniforms');
    /** @type {(name: string, length: number) => import('../../cache/scratch.js').Held} */
    const holdOf = shared
        ? (name, length)=>({ bytes: one.bytes(length), release: ()=>{}, until: ()=>{} })
        : (name, length)=>rooms.hold(name, length);
    /** @type {ReturnType<typeof createUniformArena>[]} */
    const pool = [];
    /** @type {ReturnType<typeof createUniformArena>[]} */
    const made = [];
    /** @type {number[]} */
    const read = [];
    /** @type {{ arena: ReturnType<typeof createUniformArena>, blocks: { block: Float32Array, wrote: number[] }[] } | null} */
    let inFlight = null;
    let heldMost = 0;
    for (let frame = 0; frame < 12; frame++)
    {
        let arena = pool.pop();
        if (!arena)
        {
            arena = createUniformArena(256, holdOf);
            made.push(arena);
        }
        arena.reset();
        const blocks = [];
        const draws = 4 + next() % 24;
        for (let draw = 0; draw < draws; draw++)
        {
            // Mostly a draw's few registers, now and then one past the arena.
            const count = next() % 8 === 0 ? 200 + next() % 400 : 4 + next() % 60;
            const written = next() % 2 === 0;
            const before = /** @type {number} */ (arena.serial);
            /** @type {Float32Array} */
            const block = arena.block(count, written).floats;
            assert.equal(arena.serial, before);
            assert.equal(block.length, count);
            if (!written)
            {
                assert.ok(block.every(value=>value === 0), 'a block not written reads zero');
            }
            const wrote = [];
            for (let at = 0; at < count; at += 1 + next() % 3)
            {
                block[at] = (next() % 100000) / 7;
                wrote.push(at, block[at]);
            }
            blocks.push({ block, wrote });
        }
        heldMost = Math.max(heldMost, rooms.figures().held);
        others();
        // The frame before replays now, after this one took its blocks.
        if (inFlight)
        {
            for (const { block, wrote } of inFlight.blocks)
            {
                for (let at = 0; at < wrote.length; at += 2)
                {
                    read.push(block[wrote[at]] === wrote[at + 1] ? 1 : 0);
                }
            }
            pool.push(inFlight.arena);
        }
        inFlight = { arena, blocks };
    }
    for (const arena of made)
    {
        arena.release();
    }
    one.release();
    const figures = rooms.figures();
    // The rooms kept for a next hold go with the holder.
    rooms.releaseAll();
    const released = await owner?.close();
    runCache?.close();
    // An arena's first hold is its own; every one past those is a generation grown.
    return { read, grew: figures.holds - made.length, heldMost, figures, released };
}

test('a frame\'s uniform blocks read at replay what their draws wrote, from a roomy cache and '
    + 'a cramped one, across the arena growing', async()=>{
    for (const where of /** @type {const} */ (['thread', 'small']))
    {
        let grew = 0;
        for (const seed of [1, 2, 3, 4, 5, 6])
        {
            const cached = await run(seed, where);
            const at = `${where}, seed ${seed}`;
            assert.ok(cached.read.length > 0, at);
            assert.ok(cached.read.every(ok=>ok === 1), `${at}: every block reads what was written`);
            assert.ok(cached.figures.held === 0 && cached.figures.refused === 0,
                `${at}: every generation let go of`);
            assert.ok(cached.heldMost > 0, `${at}: the arenas held in the cache`);
            if (where === 'thread')
            {
                assert.deepEqual(cached.released, { bodies: 0, bytes: 0, waiting: 0 }, at);
            }
            grew += cached.grew;
        }
        assert.ok(grew > 0, `${where}: arenas grew mid-frame`);
    }
});

test('the gate sees arenas that share their memory', async()=>{
    for (const where of /** @type {const} */ (['thread', 'small']))
    {
        let wrong = 0;
        for (const seed of [1, 2, 3])
        {
            const shared = await run(seed, where, { shared: true });
            wrong += shared.read.filter(ok=>ok === 0).length;
        }
        assert.ok(wrong > 0, `${where}: a frame's blocks overwritten before its replay`);
    }
});

test('a frame takes the blocks the frame before took, making none, in whatever order its draws'
    + ' come', async()=>{
    const small = await testCache({ budget: 1 << 20, segmentBytes: 256 << 10 });
    const rooms = createScratches(small.space('scratch').hold);
    const arena = createUniformArena(4096, rooms.hold);
    const lengths = [16, 64, 80, 16, 64, 80, 5];
    arena.reset();
    const first = new Set(lengths.map(count=>arena.block(count).floats));
    assert.equal(first.size, lengths.length, 'each draw its own');
    arena.reset();
    for (const count of [5, 80, 16, 80, 64, 16, 64])
    {
        const block = arena.block(count).floats;
        assert.ok(first.delete(block), `a block of ${count} taken again`);
        assert.equal(block.length, count);
    }
    arena.release();
});

test('lengths no draw takes any more do not grow the arena', async()=>{
    const small = await testCache({ budget: 1 << 20, segmentBytes: 256 << 10 });
    const rooms = createScratches(small.space('scratch').hold);
    const arena = createUniformArena(1024, rooms.hold);
    for (let frame = 0; frame < 400; frame++)
    {
        arena.reset();
        // Four hundred floats a frame, of lengths of its own.
        for (let draw = 0; draw < 4; draw++)
        {
            arena.block(100 + frame).floats;
        }
        assert.ok(rooms.figures().heldBytes <= 64 << 10,
            `frame ${frame} holds ${rooms.figures().heldBytes} bytes`);
    }
    arena.release();
    assert.equal(rooms.figures().held, 0);
});

test('a block taken again in a later frame forgets where the ring laid it', async()=>{
    const { api } = await testCache({ budget: 4 << 20, segmentBytes: 1 << 20 });
    const arena = createUniformArena(1 << 10, (name, length)=>api.hold(name, length));
    const block = arena.block(16);
    block.laying = 7;
    arena.reset();
    assert.equal(arena.block(16), block, 'the same record');
    assert.equal(block.laying, 0, 'other bytes: laid again');
    arena.release();
});

test('an arena a level\'s load made large goes back to what its frames take, and stays there',
    async()=>{
        const cache = await testCache();
        const rooms = createScratches(cache.space('scratch').hold);
        /** The rooms the arena holds now. @type {Set<Uint8Array>} */
        const live = new Set();
        const arena = createUniformArena(1024, (name, length)=>{
            const held = rooms.hold(name, length);
            live.add(held.bytes);
            return { bytes: held.bytes, until: held.until, release: ()=>{
                live.delete(held.bytes);
                held.release();
            } };
        });
        /** @param {number} draws */
        const frame = draws=>{
            arena.reset();
            const blocks = Array.from({ length: draws }, (_, draw)=>{
                const { floats } = arena.block(64);
                assert.ok(floats.every(value=>value === 0));
                assert.ok([...live].some(({ buffer, byteOffset, byteLength })=>
                    buffer === floats.buffer && byteOffset <= floats.byteOffset
                    && floats.byteOffset + 256 <= byteOffset + byteLength), 'in a room held');
                return floats.fill(draw + 1);
            });
            blocks.forEach((floats, draw)=>assert.ok(floats.every(value=>value === draw + 1)));
        };
        frame(1000);
        const loaded = rooms.figures().heldBytes;
        for (let shown = 0; shown < 2 * SETTLE_FRAMES; shown++)
        {
            frame(100);
        }
        const { heldBytes, spare } = rooms.figures();
        assert.ok(loaded >= 1000 * 256 && heldBytes <= 2 * 100 * 256, `${loaded}, ${heldBytes}`);
        for (let shown = 0; shown < 5 * SETTLE_FRAMES; shown++)
        {
            frame(80 + shown % 20);
        }
        assert.equal(rooms.figures().byName['d3d/uniforms'].bytes, heldBytes);
        assert.equal(rooms.figures().spare.asked['d3d/uniforms'], spare.asked['d3d/uniforms'],
            'no room asked for in play');
        arena.release();
    });

<<<<<<< ours
test('a cache with no room for twice a frame\'s blocks gives what it has, and no draw is lost',
    async()=>{
        const cache = await testCache({ budget: 1 << 20, segmentBytes: 256 << 10 });
        const { hold } = cache.space('scratch');
        /** The most one piece may be: a cache in pieces, or full but for it. */
        let most = Infinity;
        const rooms = createScratches((key, length, options)=>(length > most ? null
            : hold(key, length, options)));
        const arena = createUniformArena(1024, rooms.hold);
        for (const piece of [Infinity, 16 << 10, 4 << 10, Infinity])
        {
            most = piece;
            arena.reset();
            const blocks = Array.from({ length: 200 }, (_, draw)=>{
                const { floats } = arena.block(draw % 50 === 7 ? 1024 : 64);
                assert.ok(floats.every(value=>value === 0), `draw ${draw}`);
                return floats.fill(draw + 1);
            });
            blocks.forEach((floats, draw)=>assert.ok(floats.every(value=>value === draw + 1)));
        }
        arena.release();
        assert.equal(rooms.figures().held, 0);
        // One it has no room for at all is refused still.
        most = 0;
        assert.throws(()=>arena.block(1 << 16), { name: 'NoRoom' });
    });

test('a frame of 711 KB of constants reads the same laid in pieces of a page as in one', async()=>{
    /** @param {number} most  the largest room the cache gives */
    const frame = async most=>{
        const cache = await testCache({ budget: 8 << 20, segmentBytes: 2 << 20 });
        const { hold } = cache.space('scratch');
        let asks = 0;
        const rooms = createScratches((key, length, options)=>{
            asks++;
            return length > most ? null : hold(key, length, options);
        });
        const arena = createUniformArena(1 << 16, rooms.hold);
        const next = random(29);
        const blocks = [];
        let bytes = 0;
        // Now and then a vertex stage's 256 registers whole: a page by itself.
        while (bytes < 711 << 10)
        {
            const { floats } = arena.block(next() % 8 === 0 ? 1024 : 4 + next() % 400, true);
            for (let at = 0; at < floats.length; at++)
            {
                floats[at] = next() % 100000 / 7;
            }
            bytes += floats.byteLength;
            blocks.push(floats);
        }
        const read = blocks.map(floats=>[...floats]);
        const { holds } = rooms.figures();
        arena.release();
        return { read, holds, asks };
    };
    const whole = await frame(Infinity);
    const pieces = await frame(4096);
    assert.deepEqual(pieces.read, whole.read);
    // What a cache in pages costs the frame: some 220 rooms for its 585 blocks, two asks for each.
    assert.ok(whole.holds === 2 && pieces.holds < 250 && pieces.asks < 550,
        `${whole.holds}, ${pieces.holds} rooms and ${pieces.asks} asks`);
=======
test('a frame heavier than any before asks for no more in one run than a piece, and none that was'
    + ' laid moves', async()=>{
    const { api } = await testCache();
    /** @type {number[]} */
    const asked = [];
    const arena = createUniformArena(1 << 15, (name, length, whole)=>{
        asked.push(length);
        return /** @type {any} */ (api).hold(name, length, whole);
    });
    /** @param {number} draws */
    const frame = draws=>{
        arena.reset();
        const blocks = Array.from({ length: draws }, (_, draw)=>{
            const { floats } = arena.block(200 + draw % 3 * 16, true);
            return floats.fill(draw);
        });
        assert.ok(blocks.every((floats, draw)=>floats.every(value=>value === draw)));
    };
    frame(100);
    // Some three megabytes, as the frame of Crysis was that asked for them at once.
    frame(3500);
    assert.ok(asked.length > 20);
    assert.ok(Math.max(...asked) <= 128 << 10, `${Math.max(...asked)} bytes in one run`);
    const before = asked.length;
    frame(3500);
    assert.equal(asked.length, before);
    arena.release();
});

test('a frame the cache has no room for takes a piece of an arena no frame is in', async()=>{
    const { api } = await testCache();
    let full = false;
    /** @type {Parameters<typeof createUniformArena>[1]} */
    const hold = (name, length, whole)=>{
        if (full)
        {
            throw Object.assign(new RangeError('full'), { name: 'NoRoom' });
        }
        return /** @type {any} */ (api).hold(name, length, whole);
    };
    const idle = createUniformArena(1024, hold);
    const lent = Array.from({ length: 40 }, ()=>idle.block(100));
    idle.reset();
    const arena = createUniformArena(1024, hold, floats=>idle.lend(floats));
    const first = Array.from({ length: 10 }, (_, k)=>arena.block(100, true).floats.fill(k + 1));
    full = true;
    const more = Array.from({ length: 30 }, (_, k)=>arena.block(100, true).floats.fill(k + 11));
    [...first, ...more].forEach((floats, k)=>
        assert.ok(floats.every(value=>value === k + 1), `block ${k}`));
    assert.throws(()=>{
        for (;;)
        {
            arena.block(100, true);
        }
    }, { name: 'NoRoom' }, 'none left to lend');
    assert.throws(()=>arena.block(100, true), { name: 'NoRoom' });
    full = false;
    assert.notEqual(arena.block(100, true).floats, first[0], 'over it as soon as there is room');
    // What it lent is another's: its next frame lays anew.
    const again = idle.block(100, true);
    assert.ok(!lent.includes(again));
    again.floats.fill(99);
    first.forEach((floats, k)=>assert.ok(floats.every(value=>value === k + 1)));
    arena.release();
    idle.release();
>>>>>>> theirs
});
