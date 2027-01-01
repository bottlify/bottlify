/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { RoomRefused, createMemory } from '@bottlify/cellar';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FIRST_HANDLE, createHandleTable } from './handles.js';

test('handles are opaque, distinct and aligned', ()=>{
    const table = createHandleTable();
    const a = table.open('event', { name: 'a' });
    const b = table.open('event', { name: 'b' });

    assert.notEqual(a, b);
    assert.equal(a % 4, 0, 'a guest treating a handle as an index or pointer breaks loudly');
    assert.equal(b % 4, 0);
    assert.notEqual(a, 0, 'zero is not a handle');
});

test('no handle is a value a brush argument means as a system colour plus one', ()=>{
    // COLOR_* + 1, up to 31: user32 reads a class background or a FillRect
    // brush at or below it as a colour, and a brush is a handle of this table.
    const table = createHandleTable();
    assert.ok(table.open('gdi', {}) > 31);
});

test('resolving returns the object, and the type can be asserted', ()=>{
    const table = createHandleTable();
    const event = { signalled: false };
    const handle = table.open('event', event);

    assert.equal(table.resolve(handle), event);
    assert.equal(table.resolve(handle, 'event'), event);
    assert.equal(table.typeOf(handle), 'event');

    assert.throws(()=>table.resolve(handle, 'mutex'), /is a event, not a mutex/,
        'a handle used as the wrong kind of object is caught here, not deeper');
});

test('an invented handle is an error, not a wrong object', ()=>{
    const table = createHandleTable();
    table.open('event', {});

    assert.throws(()=>table.resolve(0x1234), /Invalid handle 0x1234/);
    assert.throws(()=>table.resolve(0), /Invalid handle/);
    assert.equal(table.typeOf(0x1234), null);
});

test('use after close lands on nothing, not on the next object', ()=>{
    const table = createHandleTable();
    const first = table.open('event', { name: 'first' });
    table.close(first);

    // The whole point of delaying reuse: this must not hand back a later object.
    const second = table.open('mutex', { name: 'second' });
    assert.notEqual(second, first, 'a freed handle is not reissued immediately');
    assert.throws(()=>table.resolve(first), /Invalid handle/);
});

test('closing twice is an error the caller can turn into a failure code', ()=>{
    const table = createHandleTable();
    const handle = table.open('event', {});

    assert.deepEqual(table.close(handle), {});
    assert.throws(()=>table.close(handle), /Cannot close invalid handle/);
});

test('a freed handle is reused only once the fresh range runs out', ()=>{
    // A deliberately tiny range, so exhaustion is reachable in a test.
    const table = createHandleTable({ limit: FIRST_HANDLE + 8 });
    const handles = [table.open('event', 1), table.open('event', 2), table.open('event', 3)];
    assert.deepEqual(handles, [FIRST_HANDLE, FIRST_HANDLE + 4, FIRST_HANDLE + 8]);

    table.close(handles[0]);
    table.close(handles[1]);

    // Fresh handles are gone, so closed ones come back — in the order they closed.
    assert.equal(table.open('event', 4), handles[0]);
    assert.equal(table.open('event', 5), handles[1]);
    assert.equal(table.resolve(handles[0]), 4);

    assert.throws(()=>table.open('event', 6), /Handle table exhausted/,
        'running out is an error, not a silently duplicated handle');
});

test('diagnostics account for every handle', ()=>{
    const table = createHandleTable();
    const a = table.open('thread', {});
    table.open('event', {});
    table.open('event', {});
    table.close(a);

    const diag = table.diagnostics();
    assert.equal(diag.open, 2);
    assert.equal(diag.opened, 3);
    assert.equal(diag.closed, 1);
    assert.equal(diag.pendingReuse, 1);
    assert.deepEqual(diag.byType, { event: 2 });
});

test('a handle adopted at a number keeps it, and fresh ones step past it', ()=>{
    const table = createHandleTable();
    assert.equal(table.adopt(0x48, 'pipe', 'inherited'), true);
    assert.equal(table.adopt(0x48, 'pipe', 'again'), false, 'a number taken');
    assert.equal(table.adopt(0x49, 'pipe', 'odd'), false, 'not a handle\'s number');
    assert.equal(table.resolve(0x48, 'pipe'), 'inherited');
    const first = table.open('event', 'a');
    const second = table.open('event', 'b');
    const third = table.open('event', 'c');
    assert.deepEqual([first, second, third], [0x40, 0x44, 0x4c]);
});

test('a closed number adopted again is not handed out a second time, and keeps its rights', ()=>{
    // DuplicateHandle with DUPLICATE_CLOSE_SOURCE puts the duplicate in the
    // source's slot: the number goes back from the free list it was put on.
    const table = createHandleTable({ limit: 0x44 });
    const a = table.open('file', 'a');
    table.open('file', 'b');
    table.close(a);
    assert.equal(table.adopt(a, 'file', 'a again', 0x80000000), true);
    assert.equal(table.access(a), 0x80000000);
    assert.throws(()=>table.open('event', 'c'), /exhausted/, 'the slot is taken, not free');
});

test('a handle\'s flags are its own: set on it, read back, gone with it', ()=>{
    // HANDLE_FLAG_INHERIT (1) and HANDLE_FLAG_PROTECT_FROM_CLOSE (2): a number
    // reused after a close starts with none, whatever the closed handle had.
    const table = createHandleTable({ limit: FIRST_HANDLE });
    const marked = table.open('event', {}, null, 1);
    assert.equal(table.flags(marked), 1);
    /** @type {any[]} */
    const seen = [];
    table.visit((handle, type, _object, access, flags)=>seen.push([handle, type, access, flags]));
    assert.deepEqual(seen, [[marked, 'event', null, 1]], 'visited with its flags');
    assert.equal(table.setFlags(marked, 3, 2), true);
    assert.equal(table.flags(marked), 2);
    assert.equal(table.setFlags(0x7770, 1, 1), false, 'no handle, no flags');
    assert.equal(table.flags(0x7770), null);

    assert.throws(()=>table.close(marked), /protected from close/);
    assert.equal(table.typeOf(marked) !== null, true, 'a handle protected from close stays open');
    table.setFlags(marked, 2, 0);
    table.close(marked);
    const reused = table.open('event', {});
    assert.equal(reused, marked, 'the same number again');
    assert.equal(table.flags(reused), 0, 'with none of the closed handle\'s flags');

    table.close(reused);
    assert.equal(table.adopt(reused, 'event', {}, null, 1), true);
    assert.equal(table.flags(reused), 1, 'an adopted handle takes the flags it is given');
});

test('closing a high inherited number keeps it out of the fresh range and preserves FIFO', ()=>{
    const table = createHandleTable({ limit: 0x50 });
    assert.ok(table.adopt(0x48, 'event', 'inherited'));
    table.close(0x48);
    const first = table.open('event', 'a');
    table.close(first);
    assert.deepEqual(['b', 'c', 'd'].map(name=>table.open('event', name)), [0x44, 0x4c, 0x50]);
    assert.equal(table.open('event', 'again'), 0x48);
    assert.equal(table.open('event', 'last'), first);
    assert.throws(()=>table.open('event', 'duplicate'), /exhausted/);
    assert.equal(table.resolve(0x48), 'again');
    assert.equal(table.diagnostics().pendingReuse, 0);
});

test('a long sequence of closed numbers takes one interval, split only when adopted', ()=>{
    const count = 10000;
    const table = createHandleTable({ limit: FIRST_HANDLE + 4 * (count - 1) });
    for (let i = 0; i < count; i++)
    {
        const handle = table.open('event', i);
        assert.equal(handle, FIRST_HANDLE + i * 4);
        table.close(handle);
    }
    assert.equal(table.diagnostics().pendingReuse, count);
    assert.equal(table.diagnostics().reuseRanges, 1);
    const chosen = FIRST_HANDLE + 4 * (count / 2);
    assert.ok(table.adopt(chosen, 'event', 'held'));
    assert.equal(table.diagnostics().reuseRanges, 2);
    for (let i = 0; i < count; i++)
    {
        const expected = FIRST_HANDLE + i * 4;
        if (expected !== chosen)
        {
            assert.equal(table.open('event', i), expected);
        }
    }
    assert.equal(table.resolve(chosen), 'held');
    assert.equal(table.diagnostics().pendingReuse, 0);
    assert.equal(table.diagnostics().reuseRanges, 0);
});

test('fragmented closes follow FIFO through growth, wrap, adoption and disposal', async t=>{
    const run = await createMemory({ memory: { hot: 8 << 20 } });
    t.after(()=>run.close());
    const held = new Set();
    let refuse = false;
    const owner = /** @type {any} */ ({
        memory: run.memory,
        /** @param {number} size */
        place(size){
            if (refuse)
            {
                throw new RangeError('no room');
            }
            const at = run.place(size);
            assert.ok(!held.has(at));
            held.add(at);
            return at;
        },
        /** @param {number} at */
        give(at){
            assert.ok(held.delete(at));
            run.give(at);
        },
    });
    const table = createHandleTable({ run: owner, limit: FIRST_HANDLE + 4 * 99 });
    const handles = Array.from({ length: 100 }, (_, i)=>table.open('event', i));
    assert.equal(held.size, 1, 'one table of open handles');
    assert.equal(table.size(), 100);
    table.close(handles[0]);
    assert.equal(table.size(), 99);
    assert.equal(held.size, 1, 'no table for one closed range');
    const pending = [handles[0]];
    for (let i = 2; i < handles.length; i += 2)
    {
        table.close(handles[i]);
        pending.push(handles[i]);
    }
    assert.equal(held.size, 2);
    for (let i = 0; i < 30; i++)
    {
        const handle = table.open('event', i);
        assert.equal(handle, pending.shift());
        table.close(handle);
        pending.push(handle);
    }
    for (const index of [39, 10, 0])
    {
        assert.ok(table.adopt(pending.splice(index, 1)[0], 'event', 'kept'));
    }
    for (const expected of pending)
    {
        assert.equal(table.open('event', 'reused'), expected);
    }
    assert.equal(held.size, 1);
    for (const handle of handles.slice().reverse())
    {
        table.close(handle);
    }
    assert.equal(table.diagnostics().reuseRanges, 1);
    assert.equal(held.size, 1);
    assert.equal(table.size(), 0);
    refuse = true;
    assert.throws(()=>table.adopt(handles[50], 'event', 'middle'), /no room/);
    assert.equal(table.size(), 0, 'a refused split leaves no handle');
    refuse = false;
    assert.ok(table.adopt(handles[50], 'event', 'middle'));
    assert.equal(held.size, 2);
    assert.equal(table.open('event', 'new'), handles[99]);
    table.dispose();
    table.dispose();
    assert.equal(held.size, 0);
});

test('open, close and adopt agree with a FIFO of distinct numbers after many wraps', async t=>{
    const run = await createMemory({ memory: { hot: 8 << 20 } });
    t.after(()=>run.close());
    let seed = 0x13572468;
    /** @param {number} n */
    const pick = n=>{
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return Math.floor(seed * n / 2 ** 32);
    };
    const pool = Array.from({ length: 70 }, (_, i)=>FIRST_HANDLE + 4 * i);
    const table = createHandleTable({ run, limit: pool[pool.length - 1] });
    const fresh = new Set(pool);
    /** @type {number[]} */
    const idle = [];
    /** @type {number[]} */
    const live = [];
    for (let i = 0; i < 5000; i++)
    {
        const action = pick(10);
        if (live.length && action < 5)
        {
            const [number] = live.splice(pick(live.length), 1);
            table.close(number);
            idle.push(number);
        }
        else if (action < 8)
        {
            const number = pool[pick(pool.length)];
            assert.equal(table.adopt(number, 'event', i), !live.includes(number));
            if (!live.includes(number))
            {
                if (!fresh.delete(number))
                {
                    idle.splice(idle.indexOf(number), 1);
                }
                live.push(number);
            }
        }
        else if (fresh.size || idle.length)
        {
            const expected = fresh.values().next().value ?? idle.shift();
            const actual = table.open('event', i);
            assert.equal(actual, expected);
            fresh.delete(actual);
            live.push(actual);
        }
        else
        {
            assert.throws(()=>table.open('event', i), /exhausted/);
        }
        assert.equal(table.diagnostics().pendingReuse, idle.length);
    }
    table.dispose();
});

test('process teardown closes protected handles without reserving reuse space', async t=>{
    const run = await createMemory({ memory: { hot: 8 << 20 } });
    t.after(()=>run.close());
    const table = createHandleTable({ run });
    const handles = Array.from({ length: 5 }, (_, i)=>table.open('event', i, null, 2));
    t.mock.method(run, 'place', ()=>assert.fail('an exiting process asked for room'));
    for (const index of [1, 3, 0, 4, 2])
    {
        assert.equal(table.close(handles[index], true), index);
    }
    assert.equal(table.diagnostics().pendingReuse, 0);
    assert.equal(table.diagnostics().open, 0);
});

test('live rights and flags are in the run\'s table, even for sparse inherited handles', async t=>{
    const run = await createMemory({ memory: { hot: 8 << 20 } });
    t.after(()=>run.close());
    const places = t.mock.method(run, 'place');
    const table = createHandleTable({ run });
    const number = 0x40000000;
    assert.ok(table.adopt(number, 'event', 'inherited', 0xffffffff, 1));
    const buffer = /** @type {SharedArrayBuffer} */ (/** @type {unknown} */ (run.memory.buffer));
    // A row's key, type, access and flags.
    const cells = new Float64Array(buffer, places.mock.calls[0].result, 128 * 4);
    const slots = { get: (/** @type {number} */ at, /** @type {number} */ column)=>cells[at * 4 + column],
        set: (/** @type {number} */ at, /** @type {number} */ column, /** @type {number} */ value)=>{
            cells[at * 4 + column] = value;
        } };
    const row = Array.from({ length: 128 }, (_, at)=>slots.get(at, 0)).indexOf(number);
    assert.equal(slots.get(row, 2), 0xffffffff);
    assert.equal(slots.get(row, 3), 1);
    slots.set(row, 3, 2);
    assert.throws(()=>table.close(number), /protected/);
    assert.equal(table.setFlags(number, 2, 0), true);
    assert.ok(table.replace(number, -1, 1));
    assert.equal(slots.get(row, 2), -1);
    assert.equal(table.access(number), -1);
    table.close(number);
    assert.equal(slots.get(row, 0), 0);
    assert.ok(table.adopt(number, 'file', 'again'));
    assert.equal(table.access(number), null);
    assert.equal(table.flags(number), 0);
    assert.equal(table.typeOf(number), 'file');
    table.dispose();
});

/** A run with no room: a wait for it throws, and what does not wait is told. @type {any} */
const noRoom = (/** @type {number} */ _bytes, /** @type {{ wait?: boolean }} */ options)=>{
    if (options?.wait === false)
    {
        return -1;
    }
    throw new RoomRefused('no room', 'none');
};

test('refusing a larger table consumes neither a fresh nor a reused number', async t=>{
    const run = await createMemory({ memory: { hot: 8 << 20 } });
    t.after(()=>run.close());
    // 97 numbers, and a table that holds 96 before it grows.
    const table = createHandleTable({ run, limit: FIRST_HANDLE + 96 * 4 });
    const closed = table.open('thread', 'closed');
    for (let i = 0; i < 80; i++)
    {
        table.open('thread', i);
    }
    const place = t.mock.method(run, 'place', noRoom);
    for (let i = 80; i < 95; i++)
    {
        table.open('thread', i);
    }
    assert.throws(()=>table.open('event', 'fresh'), /no room/);
    table.close(closed);
    assert.equal(table.open('event', 'last'), FIRST_HANDLE + 96 * 4, 'the fresh number is left');
    assert.throws(()=>table.open('event', 'reused'), /no room/);
    assert.equal(table.diagnostics().pendingReuse, 1);
    place.mock.restore();
    assert.equal(table.open('event', 'reused'), closed);
    table.dispose();
});

test('there is room for the next handles before they are asked for', async t=>{
    const run = await createMemory({ memory: { hot: 8 << 20 } });
    t.after(()=>run.close());
    const table = createHandleTable({ run });
    // The first table takes 96: eight before that the next is made.
    for (let i = 0; i < 80; i++)
    {
        table.open('thread', i);
    }
    const none = t.mock.method(run, 'place', noRoom);
    while (none.mock.callCount() === 0)
    {
        table.open('thread', 'the room ahead refused is no failure of this one');
    }
    assert.equal(table.size(), 89);
    table.room();
    while (table.size() < 96)
    {
        table.open('thread', 'there are rows');
    }
    assert.throws(()=>table.room(), RoomRefused);
    assert.throws(()=>table.open('event', 'none'), RoomRefused);
    assert.equal(table.size(), 96);
    none.mock.restore();
    assert.equal(table.open('event', 'last'), FIRST_HANDLE + 96 * 4, 'no number was lost');
    table.dispose();
});

test('a close does not fail for want of memory: its number is only not used again', async t=>{
    const run = await createMemory({ memory: { hot: 8 << 20 } });
    t.after(()=>run.close());
    const table = createHandleTable({ run, limit: FIRST_HANDLE + 3 * 4 });
    const handles = [0, 1, 2, 3].map(i=>table.open('event', i));
    table.close(handles[0]);
    const none = t.mock.method(run, 'place', noRoom);
    assert.equal(table.close(handles[2]), 2);
    assert.equal(table.typeOf(handles[2]), null);
    none.mock.restore();
    assert.equal(table.open('event', 'again'), handles[0]);
    assert.throws(()=>table.open('event', 'none'), /exhausted/);
    table.dispose();
});
