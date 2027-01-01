/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The clock-driven timer contract, with the real scheduler and the real
 * synchronisation objects.
 *
 * A waitable timer's signal is a property of the object and the guest's
 * clock, not of the wait that happens to observe it. The tests below pin the
 * orderings the old event-plus-side-table model could not express: a waiter
 * that parks *before* the timer is armed is released when the due time
 * arrives, a periodic timer re-signals with no thread present between the
 * periods, and the reset discipline follows the object's manual/auto kind.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testRun } from '../../../system/byte-run.fixture.js';
import { createSwitcher } from './switch.js';
import { createSyncObjects } from './sync.js';
import { oneExecutorCpu, scheduled } from './cpu.fixture.js';
import { stackByEsp } from '../../cpu/stack-pointer.fixture.js';

/**
 * A scheduler on a clock the test moves, with a cpu that runs no
 * instructions, so only the clock and the object state are under test.
 */
function harness(){
    let clock = 0;
    const cpu = {
        ...oneExecutorCpu,
        captureContext: ()=>({}),
        restoreContext: ()=>{},
        resumeContextAt: ()=>{},
        newContext: ()=>({}),
        runSlice: ()=>0,
        ...stackByEsp,
        readReg32: ()=>0,
        eip: ()=>0,
    };
    const switcher = createSwitcher({ cpu });
    const sched = scheduled({
        cpu,
        switcher,
        quantum: 1000,
        now: ()=>clock,
        /** @param {number} deadline */
        skipTo: deadline=>{
            const jump = Math.max(0, deadline - clock);
            clock = deadline;
            return jump > 0;
        },
    });
    const sync = createSyncObjects({ run: testRun, scheduler: sched });
    return {
        sync,
        sched,
        now: ()=>clock,
        /** @param {string} name */
        thread: name=>sched.create({ entry: 1, stackTop: 2, tebAddress: 0, name }),
    };
}

test('a waiter that parked before the arm is released when the due time arrives', ()=>{
    const h = harness();
    const a = h.thread('a');
    const b = h.thread('b');
    const timer = h.sync.createTimer({ manualReset: true, name: 'tick' });

    // The deadlock's ordering: both waits run before the timer is armed.
    assert.equal(h.sync.wait(timer, a), null, 'a parks on the object');
    assert.equal(h.sync.wait(timer, b), null, 'and so does b');

    h.sync.armTimer(timer, 1016, 0);
    const turn = h.sched.runOnce();

    assert.equal(h.now(), 1016, 'the clock moved to the due time');
    assert.equal(a.waitResult, 0, 'a was released with WAIT_OBJECT_0');
    assert.equal(b.waitResult, 0, 'and so was b: a manual-reset timer releases everyone');
    assert.equal(timer.signalled, true, 'and stays signalled');
    assert.equal(turn.ran, a, 'a found something to run afterwards');
});

test('a synchronisation timer releases one waiter and resets', ()=>{
    const h = harness();
    const a = h.thread('a');
    const b = h.thread('b');
    const timer = h.sync.createTimer({ manualReset: false, name: 'tick' });

    h.sync.wait(timer, a);
    h.sync.wait(timer, b);
    h.sync.armTimer(timer, 1016, 0);
    h.sched.runOnce();

    assert.equal(a.waitResult, 0, 'the first waiter took the signal');
    assert.equal(b.state, 'blocked', 'the second is still waiting');
    assert.equal(timer.signalled, false, 'and the wait that took it reset the timer');
    assert.equal(timer.waiters.count, 1);
});

test('a periodic timer re-signals a period on, with nothing waiting in between', ()=>{
    const h = harness();
    const a = h.thread('a');
    const timer = h.sync.createTimer({ manualReset: false, name: 'tick' });
    h.sync.armTimer(timer, 1010, 20);

    h.sync.wait(timer, a);
    h.sched.runOnce();
    assert.equal(a.waitResult, 0, 'the first period');
    assert.equal(h.now(), 1010);

    h.sync.wait(timer, a);
    h.sched.runOnce();
    assert.equal(a.waitResult, 0, 'the next period, with no wait in between');
    assert.equal(h.now(), 1030, 'exactly one period later');
    assert.equal(timer.due, 1050, 'and it is armed again');
});

test('a timed wait shorter than the due time times out and leaves the timer queue', ()=>{
    const h = harness();
    const a = h.thread('a');
    const timer = h.sync.createTimer({ manualReset: false, name: 'tick' });
    h.sync.armTimer(timer, 1016, 0);

    assert.equal(h.sync.wait(timer, a, { deadline: 1005, result: 0x102 }), null);
    h.sched.runOnce();

    assert.equal(a.waitResult, 0x102, 'the wait ended on its own deadline');
    assert.equal(timer.waiters.count, 0, 'and it is not left in the timer queue');
    assert.equal(h.sched.nextDeadline(), 1016, 'the timer is still armed for its due time');
});

test('a cancelled timer leaves its waiters parked and the clock idle', ()=>{
    const h = harness();
    const a = h.thread('a');
    const timer = h.sync.createTimer({ manualReset: false, name: 'tick' });
    h.sync.armTimer(timer, 1016, 20);

    h.sync.wait(timer, a);
    h.sync.cancelTimer(timer);

    assert.equal(h.sched.nextDeadline(), null, 'nothing is waiting on time any more');
    assert.deepEqual(h.sched.runOnce(), { ran: null, instructions: 0, switched: false,
        elsewhere: false, worked: 0, rung: undefined });
    assert.equal(a.state, 'blocked', 'the waiter is still parked');
    assert.equal(timer.signalled, false, 'and cancelling did not signal it');
});

test('a timer among a set releases the wait with the index of the object that came', ()=>{
    const h = harness();
    const a = h.thread('a');
    const timer = h.sync.createTimer({ manualReset: false, name: 'tick' });
    const event = h.sync.createEvent({ name: 'other' });
    h.sync.armTimer(timer, 1000, 0);

    assert.equal(h.sync.waitAny([timer, event], a), null, 'the set is not ready yet');
    h.sched.runOnce();

    // The answer names the object: index 0, the timer. A wait on a set that
    // reported the first member every time takes the wrong branch in the
    // program that built the set.
    assert.equal(a.waitResult, 0, 'WAIT_OBJECT_0 + 0');
});

test('a timer tells whoever armed it of every expiry, with the time it came due', ()=>{
    // How a completion routine is queued: once per expiry, never after a cancel.
    const h = harness();
    const timer = h.sync.createTimer({ manualReset: false, name: 'tick' });
    /** @type {number[]} */
    const fired = [];
    h.sync.armTimer(timer, 1010, 20, at=>fired.push(at));
    const a = h.thread('a');

    h.sync.wait(timer, a);
    h.sched.runOnce();
    h.sync.wait(timer, a);
    h.sched.runOnce();
    assert.deepEqual(fired, [1010, 1030]);

    h.sync.cancelTimer(timer);
    assert.equal(timer.fired, null, 'and a cancelled timer tells nobody');
});

test('a block made inside an alertable call is alertable until it wakes, and no other is', ()=>{
    const h = harness();
    const a = h.thread('a');
    const event = h.sync.createEvent({ name: 'never' });

    h.sync.wait(event, a);
    assert.equal(a.alertable, false, 'an ordinary wait');
    h.sched.wake(a);
    h.sync.stopWaiting(a);

    a.enteringAlertable = true;
    h.sync.wait(event, a);
    a.enteringAlertable = false;
    assert.equal(a.alertable, true);

    h.sched.wake(a);
    assert.equal(a.alertable, false, 'the wake ends it, whatever woke it');
});

test('a thread that stops waiting leaves every queue, so the object goes to someone else', ()=>{
    const h = harness();
    const a = h.thread('a');
    const b = h.thread('b');
    const event = h.sync.createEvent({ name: 'once' });

    h.sync.waitAny([event], a);
    h.sync.wait(event, b);
    h.sync.stopWaiting(a);
    h.sched.wake(a);
    h.sync.setEvent(event);

    assert.equal(b.state, 'ready', 'the waiter still in the queue took it');
    assert.equal(event.waiters.count, 0);
});

test('the soonest deadline is named by what waits on it', ()=>{
    const h = harness();
    const a = h.thread('a');
    const b = h.thread('b');
    assert.equal(h.sched.nextDeadlineOn(), null, 'nothing waits on time');
    h.sched.block(a, 'Sleep', { deadline: 1020, result: 0 });
    h.sched.block(b, 'an event', { deadline: 1010, result: 0x102 });
    assert.equal(h.sched.nextDeadlineOn(), 'an event', 'the sooner of the two');
    const timer = h.sync.createTimer({ manualReset: false, name: 'tick' });
    h.sync.armTimer(timer, 1005, 0);
    assert.equal(h.sched.nextDeadlineOn(), 'timer', 'a timer due sooner still');
});

test('a one-shot that fired leaves nothing armed under its token for a later cancel to take', ()=>{
    // A token is spent once its one-shot has fired, and the scheduler hands it
    // to the next timer armed: a cancel of the first, or its arming again,
    // must not disarm the second.
    const h = harness();
    const first = h.sync.createTimer({ manualReset: true, name: 'once' });
    const second = h.sync.createTimer({ manualReset: true, name: 'later' });
    h.sync.armTimer(first, 1010, 0);
    h.sync.wait(first, h.thread('a'));
    h.sched.runOnce();
    assert.equal(first.signalled, true);

    h.sync.armTimer(second, 1030, 0);
    h.sync.cancelTimer(first);
    h.sync.armTimer(first, 1050, 0);
    assert.equal(h.sched.nextDeadline(), 1030, 'the second is still armed');
    h.sync.cancelTimer(second);
    assert.equal(h.sched.nextDeadline(), 1050, 'and the first armed again');
});

test('timers come due in the order of their due times, those due together as armed', ()=>{
    const h = harness();
    /** @type {string[]} */
    const order = [];
    const arm = (/** @type {string} */ name, /** @type {number} */ due)=>
        h.sync.armTimer(h.sync.createTimer({ manualReset: true, name }), due, 0,
            ()=>order.push(name));
    // The clock past them all before any is armed, so one turn finds them
    // all due together.
    h.sched.block(h.thread('a'), 'Sleep', { deadline: 1040, result: 0 });
    h.sched.runOnce();
    arm('late', 1030);
    arm('early', 1010);
    arm('tie-first', 1020);
    arm('tie-second', 1020);
    h.sched.runOnce();
    assert.deepEqual(order, ['early', 'tie-first', 'tie-second', 'late']);
});

test('a periodic timer first due between two milliseconds comes due at whole ones after', ()=>{
    // As one armed for now with a period is: whoever counts its ticks by the millisecond clock
    // reads the same millisecond of each, a wake a little late or not.
    const h = harness();
    const timer = h.sync.createTimer({ manualReset: false, name: 'tick' });
    h.sync.armTimer(timer, 1000.97, 16);
    const thread = h.thread('a');
    /** @type {number[]} */
    const woke = [];
    for (let round = 0; round < 4; round++)
    {
        h.sync.wait(timer, thread);
        h.sched.runOnce();
        woke.push(h.now());
    }
    assert.deepEqual(woke, [1000.97, 1016, 1032, 1048]);
});

test('a call the host holds has its deadline among the machine\'s, until it is answered', ()=>{
    const h = harness();
    const a = h.thread('a');
    const b = h.thread('b');
    h.sched.block(b, 'an event', { deadline: 500, result: 1 });
    h.sched.parkUntil(a, 30);
    a.awaitingHost = true;
    assert.equal(h.sched.nextDeadline(), 30, 'the sooner of the two');
    // A call made inside it says its own, and the outer one its own again.
    h.sched.parkUntil(a, 20);
    assert.equal(h.sched.nextDeadline(), 20);
    h.sched.parkUntil(a, Infinity);
    assert.equal(h.sched.nextDeadline(), 500, 'one that waits for ever has none');
    h.sched.parkUntil(a, 40);
    a.awaitingHost = false;
    assert.equal(h.sched.nextDeadline(), 500, 'answered, it has none');
});

test('a held call\'s deadline come ends the machine\'s wait and is not the thread\'s answer', ()=>{
    const h = harness();
    const a = h.thread('a');
    h.sched.parkUntil(a, 30);
    a.awaitingHost = true;
    const { ran } = h.sched.runOnce();
    assert.equal(h.now(), 30);
    assert.equal(ran, null, 'the call has not answered');
    assert.equal(a.state, 'ready');
    assert.equal(h.sched.nextDeadline(), null, 'passed once');
});

test('a block a held call\'s answer makes keeps its own deadline', ()=>{
    const h = harness();
    const a = h.thread('a');
    h.sched.parkUntil(a, 30);
    a.awaitingHost = true;
    h.sched.block(a, 'an event', { deadline: 70, result: 1 });
    a.awaitingHost = false;
    assert.equal(h.sched.nextDeadline(), 70);
    h.sched.parkUntil(a, 10);
    assert.equal(h.sched.nextDeadline(), 70, 'and nothing parks a thread that is blocked');
});
