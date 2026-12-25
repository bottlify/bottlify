/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOver } from '../common/guest.fixture.js';
import { PASSED_OVER_MS, createCriticalSections } from './critical.js';
import { COUNTERS, CRITICAL_SECTION, LOCK } from './lock-code.js';

const CS = CRITICAL_SECTION.at(4);
const PARKED = Object.freeze({ parked: true });

/** @param {Uint8Array} bytes @param {number} at */
const i32 = (bytes, at)=>bytes[at] | bytes[at + 1] << 8
    | bytes[at + 2] << 16 | bytes[at + 3] << 24;

test('the counters block is two dwords the fast paths increment', ()=>{
    assert.equal(COUNTERS.SIZE, 8);
    assert.equal(COUNTERS.LEFT - COUNTERS.ENTERED, 4);
});

/** The host's half, with a memory and threads the test drives by hand. */
function machine(){
    const memory = new Uint8Array(0x10000);
    let free = 0x100;
    /** @type {{ thread: any, reason: string }[]} */
    const blocked = [];
    /** @type {{ thread: any, result: number | undefined }[]} */
    const woken = [];
    /** @type {any} */
    let current = { id: 7, name: 'main' };
    let clock = 0;
    const sections = createCriticalSections({
        guest: guestOver(memory),
        currentThread: ()=>current,
        block: (thread, reason)=>{
            blocked.push({ thread, reason });
        },
        wake: (thread, result)=>{
            woken.push({ thread, result });
            return true;
        },
        now: ()=>clock,
        park: ()=>PARKED,
        allocate: bytes=>{
            const at = free;
            free += bytes;
            return at;
        },
        isHandle: handle=>handle === 0x44,
    });
    /** @param {number} at */
    const get32 = at=>i32(memory, at);
    const view = new DataView(memory.buffer);
    return {
        sections, blocked, woken, get32, memory,
        /** A section somebody holds. @param {number} at @param {any} owner */
        held: (at, owner)=>{
            view.setInt32(at + CS.LockCount, -2, true);
            view.setInt32(at + CS.RecursionCount, 1, true);
            view.setInt32(at + CS.OwningThread, owner.id, true);
        },
        /** @param {any} thread */
        run: thread=>{
            current = thread;
        },
        /** @param {number} ms */
        pass: ms=>{
            clock += ms;
        },
    };
}

const SECTION = 0x9000;
const main = { id: 7, name: 'main' };

test('a contended entry queues the caller, and a release frees the section and wakes it', ()=>{
    const m = machine();
    const waiter = { id: 9, name: 'thread-2' };
    m.held(SECTION, main);
    m.run(waiter);
    assert.equal(m.sections.enter(SECTION), PARKED);
    assert.deepEqual(m.blocked.map(one=>one.thread), [waiter]);
    assert.match(m.blocked[0].reason, /critical section 0x9000 \(lock -6, owner 7/);
    assert.deepEqual(m.sections.waiting(), ['thread-2: critical section 0x9000']);

    m.run(main);
    m.sections.leave(SECTION);
    assert.deepEqual(m.woken, [{ thread: waiter, result: 0 }], 'to try for it');
    assert.equal(m.get32(SECTION + CS.LockCount), -3, 'free, and nobody else is to be woken');
    assert.equal(m.get32(SECTION + CS.OwningThread), 0, 'nobody\'s');

    m.run(waiter);
    assert.equal(m.sections.enter(SECTION, true), 1);
    assert.equal(m.get32(SECTION + CS.LockCount), -2);
    assert.equal(m.get32(SECTION + CS.OwningThread), 9);
    assert.equal(m.get32(SECTION + CS.RecursionCount), 1);
    m.sections.leave(SECTION);
    assert.equal(m.get32(SECTION + CS.LockCount), -1, 'free, with nobody waiting');
    assert.equal(m.woken.length, 1);
});

test('a thread that enters before the woken waiter runs has the section, and no turn is given away',
    ()=>{
        const m = machine();
        const waiter = { id: 9, name: 'waiter' };
        const other = { id: 11, name: 'other' };
        m.held(SECTION, main);
        for (const thread of [waiter, other])
        {
            m.run(thread);
            m.sections.enter(SECTION);
        }
        m.run(main);
        for (let round = 0; round < 10; round++)
        {
            m.sections.leave(SECTION);
            assert.equal(m.sections.enter(SECTION), 1);
        }
        assert.equal(m.woken.length, 1, 'one on its way is enough');

        // It loses and waits on, still before the one that came after it.
        m.run(waiter);
        assert.equal(m.sections.enter(SECTION, true), PARKED);
        assert.deepEqual(m.sections.waiting(), ['waiter: critical section 0x9000',
            'other: critical section 0x9000']);
        assert.equal(m.sections.diagnostics().lost, 1);
        m.run(main);
        m.sections.leave(SECTION);
        assert.equal(m.woken.at(-1)?.thread, waiter);
        assert.equal(m.woken.length, 2);
    });

test('a waiter passed over for long enough is handed the section', ()=>{
    const m = machine();
    const waiter = { id: 9, name: 'waiter' };
    m.held(SECTION, main);
    m.run(waiter);
    m.sections.enter(SECTION);
    let ms = 0;
    for (; ms < 1000 && m.sections.diagnostics().handoffs === 0; ms++)
    {
        m.run(main);
        m.sections.leave(SECTION);
        if (m.sections.enter(SECTION) === PARKED)
        {
            break;
        }
        m.run(waiter);
        assert.equal(m.sections.enter(SECTION, true), PARKED);
        m.pass(1);
    }
    assert.equal(ms, PASSED_OVER_MS, 'lost again and again, since it first waited');
    assert.deepEqual(m.woken.at(-1), { thread: waiter, result: 1 }, 'its own as it runs');
    assert.equal(m.get32(SECTION + CS.OwningThread), 9);
    assert.equal(m.get32(SECTION + CS.RecursionCount), 1);
});

test('a section let go of between the caller\'s try and its trap is taken there', ()=>{
    // The guest's try found it held; by the trap it is free.
    const m = machine();
    const late = { id: 11, name: 'thread-3' };
    m.held(SECTION, main);
    m.run(main);
    m.sections.leave(SECTION);
    m.run(late);
    assert.equal(m.sections.wait(SECTION), 1, 'answered at once');
    assert.equal(m.blocked.length, 0, 'never blocked');
    assert.equal(m.get32(SECTION + CS.OwningThread), 11);
    assert.equal(m.get32(SECTION + CS.LockCount), -2);
});

test('a release taken again on another executor before the host sees it wakes nobody', ()=>{
    const m = machine();
    m.held(SECTION, main);
    m.run({ id: 9, name: 'waiter' });
    m.sections.enter(SECTION);
    // Freed and taken by the guest's own instructions, the trap of the release on its way.
    m.sections.wake(SECTION);
    assert.deepEqual(m.woken, []);
    assert.equal(m.get32(SECTION + CS.LockCount), -6, 'the next release still owes the wake');
});

test('a release passes over a suspended waiter to one that can run', ()=>{
    // A suspended thread is not waiting on the section while it is suspended:
    // the wake goes to the next waiter, as the semaphore behind a section
    // would satisfy the next thread waiting on it.
    const m = machine();
    const suspended = { id: 2, name: 'a' };
    const running = { id: 3, name: 'b' };
    m.held(SECTION, main);
    for (const thread of [suspended, running])
    {
        m.run(thread);
        m.sections.enter(SECTION);
    }
    Object.assign(suspended, { suspendCount: 1 });
    m.run(main);
    m.sections.leave(SECTION);
    assert.deepEqual(m.woken.map(one=>one.thread), [running]);
    assert.deepEqual(m.sections.waiting(), ['a: critical section 0x9000'],
        'and the suspended one is still queued');
});

test('a section with only suspended waiters is free, and one resumed is woken for it', ()=>{
    const m = machine();
    const suspended = { id: 2, name: 'a', suspendCount: 0 };
    m.held(SECTION, main);
    m.run(suspended);
    m.sections.enter(SECTION);
    suspended.suspendCount = 1;
    m.run(main);
    m.sections.leave(SECTION);
    assert.equal(m.woken.length, 0);
    assert.equal(m.sections.tryEnter(SECTION), 1, 'free for whoever comes');
    m.sections.leave(SECTION);

    suspended.suspendCount = 0;
    m.sections.resumed(suspended);
    assert.deepEqual(m.woken.map(one=>one.thread), [suspended]);
    m.sections.resumed({ id: 5, name: 'c' });
    assert.equal(m.woken.length, 1, 'a thread queued nowhere is nothing to wake');
});

test('the counters block is read by the host and written by the fast paths', ()=>{
    const m = machine();
    assert.deepEqual(m.sections.diagnostics().entered, 0, 'nothing placed yet reads as nothing');
    assert.equal(m.sections.counters(), 0x100, 'made on first use, zeroed');
    assert.equal(m.sections.counters(), 0x100, 'and only once');
    // The fast path incremented it in the guest; nothing else can.
    m.memory.set([5, 0, 0, 0, 3, 0, 0, 0], 0x100);
    assert.equal(m.sections.diagnostics().entered, 5);
    assert.equal(m.sections.diagnostics().left, 3);
});

test('a deleted section takes its queue with it', ()=>{
    const m = machine();
    m.held(SECTION, main);
    m.run({ id: 2, name: 'a' });
    m.sections.wait(SECTION);
    assert.equal(m.sections.diagnostics().queued, 1);
    m.sections.forget(SECTION);
    assert.deepEqual(m.sections.waiting(), []);
    assert.equal(m.sections.diagnostics().queued, 0);
});

test('a contended entry where LockSemaphore names nothing raises STATUS_INVALID_HANDLE',
    ()=>{
        // Wine's kernel32 sync.c test_crit_section: noncontinuable, no
        // parameters, and nobody queued.
        const m = machine();
        const section = SECTION;
        m.held(section, main);
        new DataView(m.memory.buffer).setUint32(section + CS.LockSemaphore, 0xdeadbeef, true);
        assert.throws(()=>m.sections.wait(section), (/** @type {any} */ error)=>
            error.code === 'GUEST_EXCEPTION' && error.status === 0xc0000008 && error.flags === 1
            && error.parameters.length === 0);
        assert.deepEqual(m.blocked, []);
        const count = ()=>new DataView(m.memory.buffer).getInt32(section + CS.LockCount, true);
        assert.equal(count(), -2 + LOCK.WAITER, 'the one that tried is counted before it waits');
        m.sections.leave(section);
        assert.equal(count() & LOCK.FREE, LOCK.FREE, 'and its leaving wakes nobody');

        m.held(section, main);
        new DataView(m.memory.buffer).setUint32(section + CS.LockSemaphore, 0x44, true);
        assert.equal(m.sections.wait(section), PARKED, 'one that names an object is waited on');
    });
