/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cacheSpace, joinedSpace } from './module.js';
import { cacheWrites, largeRooms } from './writes.js';
import { createScratches } from './scratch.js';
import { testCache } from './testing.fixture.js';
import { bytesPerCall } from '../../../../../tools/fixtures/allocation.mjs';

test('a hold cannot replace the room an executor is writing', async()=>{
    const space = (await testCache()).space('records');
    const room = space.room?.('x', 32);
    assert.ok(room);
    room.view.fill(7);
    assert.equal(space.hold('x', 32), null);
    assert.equal(room.done(true), true);
    assert.deepEqual(space.with('x', bytes=>bytes.slice()), new Uint8Array(32).fill(7));
});

test('a fill cannot publish a room taken by its callback', async()=>{
    const space = (await testCache()).space('records');
    let room;
    assert.equal(space.fill('x', 32, into=>{
        into.fill(7);
        room = space.room?.('x', 32);
    }), true);
    assert.equal(room, false);
    assert.deepEqual(space.with('x', bytes=>bytes.slice()), new Uint8Array(32).fill(7));
});

test('a released hold cannot abandon the next writer', async()=>{
    const space = (await testCache()).space('records');
    const held = space.hold('x', 32);
    assert.ok(held);
    held.release();
    const room = space.room?.('x', 32);
    assert.ok(room);
    held.release();
    room.view.fill(4);
    assert.equal(room.done(true), true);
});

test('an exception abandons the fill and frees its name across spaces', async()=>{
    const made = await testCache();
    const left = made.space('records');
    const right = made.space('records/a');
    assert.throws(()=>left.fill('a/x', 32, into=>{
        into[0] = 9;
        assert.equal(right.with('x', ()=>true), undefined);
        assert.equal(right.put('x', into), false);
        assert.equal(right.hold('x', 32), null);
        assert.equal(right.fill('x', 32, ()=>assert.fail()), false);
        assert.equal(right.room?.('x', 32), false);
        throw new Error('interrupted');
    }), /interrupted/);
    assert.equal(right.with('x', ()=>true), undefined);
    assert.ok(right.put('x', Uint8Array.of(3)));
    assert.equal(left.with('a/x', body=>body[0]), 3);
});

test('seeded writers keep their bytes private until commit across spaces on one reader', async()=>{
    const made = await testCache();
    const spaces = [made.space('records'), made.space('records')];
    const joined = made.join?.();
    assert.ok(joined);
    const observer = joinedSpace(joined, 'records').space;
    const keys = ['x', 'y', 'z'];
    /** @type {Map<string, { bytes: Uint8Array, value: number, held: boolean,
     *     done: (write: boolean) => boolean }>} */
    const live = new Map();
    /** @type {Map<string, number>} */
    const published = new Map();
    let seed = 937;
    const next = ()=>(seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 8;
    for (let step = 0; step < 2000; step++)
    {
        const space = spaces[next() % spaces.length];
        const key = keys[next() % keys.length];
        const current = live.get(key);
        const value = 1 + next() % 254;
        const op = next() % 6;
        if (op < 2)
        {
            const kept = op === 0 ? space.put(key, new Uint8Array(32).fill(value))
                : space.fill(key, 32, body=>{
                    body[0] = 255;
                    assert.equal(spaces[0].with(key, ()=>true), undefined);
                    assert.equal(spaces[1].room?.(key, 32), false);
                    body.fill(value);
                });
            assert.equal(kept, !current);
            if (kept)
            {
                published.set(key, value);
            }
        }
        else if (op === 2)
        {
            const held = space.hold(key, 32);
            assert.equal(held !== null, !current);
            if (held)
            {
                published.delete(key);
                live.set(key, { bytes: held.bytes.fill(value), value, held: true, done: ()=>{
                    held.release();
                    return false;
                } });
            }
        }
        else if (op === 3)
        {
            const room = space.room?.(key, 32);
            if (current)
            {
                assert.equal(room, false);
            }
            else
            {
                assert.ok(room);
                published.delete(key);
                live.set(key, { bytes: room.view.fill(value), value, held: false,
                    done: room.done });
            }
        }
        else if (current)
        {
            live.delete(key);
            const publish = !current.held && op === 4;
            assert.equal(current.done(op === 4), publish);
            if (publish)
            {
                published.set(key, current.value);
            }
            assert.equal(current.done(true), false);
        }
        for (const name of keys)
        {
            const writer = live.get(name);
            if (writer)
            {
                assert.ok(writer.bytes.every(byte=>byte === writer.value));
            }
            const expected = published.get(name);
            assert.deepEqual(observer.with(name, body=>body.slice()),
                expected === undefined ? undefined : new Uint8Array(32).fill(expected));
        }
    }
    for (const writer of live.values())
    {
        writer.done(false);
    }
});

test('dropping a prefix removes published siblings without reclaiming a live room', async()=>{
    const made = await testCache();
    const space = made.space('records');
    assert.ok(space.put('a/y', Uint8Array.of(1)));
    const room = space.room?.('a/x', 32);
    assert.ok(room);
    room.view.fill(8);
    made.space('records/a').dropPrefix('');
    assert.equal(space.look('a/y'), null);
    assert.equal(made.keeper.under('records/a/').hotBytes, 32);
    assert.ok(room.view.every(byte=>byte === 8));
    assert.ok(room.done(true));
    space.dropPrefix('a/');
    assert.equal(space.look('a/x'), null);
});

test('a prefix drop on another reader cannot lend out bytes still being written', async()=>{
    const made = await testCache();
    const first = made.space('cork');
    const second = made.anotherSpace('cork');
    const x = first.room?.('x', 32);
    assert.ok(x);
    assert.ok(first.put('published', Uint8Array.of(1)));
    second.dropPrefix('');
    assert.equal(first.look('published'), null);
    const y = second.room?.('y', 32);
    assert.ok(y);
    y.view.fill(2);
    x.view.fill(1);
    assert.ok(y.view.every(byte=>byte === 2));
    assert.ok(y.done(true));
    assert.ok(x.done(true));
    assert.equal(first.with('y', bytes=>bytes[0]), 2);
});

test('closing a standalone owner leaves a room on another reader intact', async()=>{
    const made = await testCache();
    const owner = made.api.owner('resources');
    assert.ok(owner);
    const other = made.anotherSpace(owner.prefix.slice(0, -1));
    const room = other.room?.('x', 32);
    assert.ok(room);
    assert.ok(owner.put('published', Uint8Array.of(1)));
    await owner.close();
    assert.equal(other.look('published'), null);
    assert.equal(made.keeper.under(owner.prefix).hotBytes, 32);
    room.done(false);
    assert.ok(other.put('x', Uint8Array.of(2)));
});

test('a late completion cannot publish a reused view', async()=>{
    const space = (await testCache()).space('records');
    const before = space.room?.('x', 32);
    assert.ok(before);
    before.done(false);
    const after = space.room?.('x', 32);
    assert.ok(after);
    after.view.fill(8);
    assert.equal(before.done(true), false);
    assert.equal(space.look('x'), null);
    assert.equal(after.done(true), true);
});

test('the name stays busy inside reader calls, including a failed reserve', async()=>{
    const { reader } = await testCache();
    const seen = new Set();
    /** @param {string} method */
    function check(method){
        seen.add(method);
        assert.equal(space.room?.('x', 32), false);
    }
    const space = cacheSpace({
        ...reader,
        reserve(...args){
            if (!seen.has('reserve'))
            {
                check('reserve');
                throw new Error('interrupted');
            }
            return reader.reserve(...args);
        },
        put(...args){
            check('put');
            return reader.put(...args);
        },
        hold(...args){
            check('hold');
            return reader.hold(...args);
        },
        commit(key){
            check('commit');
            return reader.commit(key);
        },
        abandon(key){
            check('abandon');
            reader.abandon(key);
        },
    }, 'records');
    assert.throws(()=>space.room?.('x', 32), /interrupted/);
    assert.ok(space.put('x', Uint8Array.of(1)));
    const held = space.hold('x', 32);
    assert.ok(held);
    held.release();
    assert.ok(space.fill('x', 32, body=>body.fill(3)));
    assert.deepEqual(seen, new Set(['reserve', 'put', 'hold', 'commit', 'abandon']));
});

test('closing an owner releases the names of its holds on the shared reader', async()=>{
    const made = await testCache();
    const owner = made.api.owner('resources');
    assert.ok(owner);
    const held = owner.space.hold('x', 32);
    assert.ok(held);
    const alias = made.space(owner.prefix.slice(0, -1));
    assert.equal(alias.room?.('x', 32), false);
    await owner.close();
    const room = alias.room?.('x', 32);
    assert.ok(room);
    held.release();
    room.view.fill(8);
    assert.ok(room.done(true));
});

test('a failed commit abandons the reservation before another writer starts', async()=>{
    const { reader } = await testCache();
    let abandoned = false;
    const space = cacheSpace({
        ...reader,
        commit(){
            throw new Error('interrupted');
        },
        abandon(key){
            assert.equal(space.room?.('x', 32), false);
            reader.abandon(key);
            abandoned = true;
        },
    }, 'records');
    const room = space.room?.('x', 32);
    assert.ok(room);
    assert.throws(()=>room.done(true), /interrupted/);
    assert.ok(abandoned);
    assert.equal(space.look('x'), null);
    assert.ok(space.put('x', Uint8Array.of(1)));
});

test('a write tells no room from another writer of the name, under way or come first', ()=>{
    let view = /** @type {Uint8Array | null} */ (null);
    let committed = true;
    const reader = /** @type {any} */ ({ reserve: ()=>view, commit: ()=>committed, abandon(){} });
    const writes = cacheWrites(reader, 0);
    assert.equal(writes.write('x', 4, ()=>assert.fail('no room to write')), null);
    view = new Uint8Array(4);
    let inner;
    assert.equal(writes.write('x', 4, ()=>{
        inner = writes.write('x', 4, ()=>assert.fail('being written'));
    }), true);
    assert.equal(inner, false);
    committed = false;
    assert.equal(writes.write('x', 4, ()=>{}), false);
});

test('a room over a mebibyte is counted by its name, asked by any road, and where there was none',
    async()=>{
        const MIB = 1 << 20;
        const cache = await testCache({ budget: 8 * MIB,
            segmentBytes: 4 * MIB });
        const counted = (/** @type {string} */ name)=>largeRooms().split('; ')
            .find(one=>one.startsWith(`${name} `));
        const space = cache.space('told');
        // As long as a mebibyte is not over it.
        space.hold('small/1', MIB)?.release();
        assert.equal(counted('told/small/#'), undefined);
        space.hold('held/1', 2 * MIB)?.release();
        space.hold('held/2', 3 * MIB)?.release();
        assert.equal(counted('told/held/#'), 'told/held/# 2: largest 3.00 MiB');
        assert.equal(space.fill('digest/0123456789abcdef', 2 * MIB, ()=>{}), true);
        assert.equal(space.put('digest/fedcba9876543210', new Uint8Array(MIB + 1)), true);
        assert.equal(counted('told/digest/#'), 'told/digest/# 2: largest 2.00 MiB');
        // Longer than all there is: each time the cache is asked.
        assert.ok(space.hold('held/3', 12 * MIB) === null);
        assert.equal(counted('told/held/#'), 'told/held/# 3: largest 12.00 MiB, refused 1');
        assert.throws(()=>createScratches(space.hold).hold('gl/rgba', 12 * MIB), /no room/);
        assert.equal(counted('told/gl/rgba/#'), 'told/gl/rgba/# 2: largest 12.00 MiB, refused 2');
        // A name being written here is not asked for again, and is not counted.
        const room = space.room?.('held/4', 2 * MIB);
        assert.ok(room);
        assert.ok(space.hold('held/4', 2 * MIB) === null);
        assert.equal(counted('told/held/#'), 'told/held/# 4: largest 12.00 MiB, refused 1');
        room.done(false);
        for (let k = 0; k < 80; k++)
        {
            space.hold(`${String.fromCharCode(97 + k % 26)}${'x'.repeat(k)}`, 2 * MIB)?.release();
        }
        assert.ok(largeRooms().split('; ').length <= 65, 'names without end are one');
        assert.match(counted('others') ?? '', /^others \d+: largest 2\.00 MiB$/);
    });

test('bodies written each under a name of its own leave nothing behind for the names', async()=>{
    // Names made before: what is counted is the writes' own.
    const names = Array.from({ length: 20_000 }, (_, k)=>`blocks/${k}`);
    const view = new Uint8Array(16);
    const writes = cacheWrites(/** @type {any} */ ({ reserve: ()=>view, commit: ()=>true,
        abandon: ()=>{} }), 0);
    let next = 0;
    const fill = ()=>{};
    const bytes = await bytesPerCall(()=>{
        writes.write(names[next], 16, fill);
        next = (next + 1) % names.length;
    });
    assert.ok(bytes < 16, `${bytes} bytes a body`);
    // Another's name stands though one never held is let go of, and frees at its own end.
    const [first, second] = [writes.room('a', 16), writes.room('b', 16)];
    assert.ok(first && second);
    first.done(true);
    assert.equal(first.done(true), false, 'done once');
    assert.equal(writes.room('b', 16), false, 'still being written');
    second.done(true);
    assert.ok(writes.room('b', 16));
});
