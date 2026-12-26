/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOver, testAtWidths } from '../common/guest.fixture.js';
import { RUN, jobLoopCode } from '../common/job-loop.js';
import { createTimerService } from './timers.js';

const PARKED = Object.freeze({ parked: true });
/** Where the loop's record is, on the thread's stack. */
const RECORD = 0x1f00;

/** A machine with one timer thread, a clock the test moves, and a shared memory. */
/**
 * @param {{ clock?: boolean, width?: 4 | 8 }} [options]  With the kernel's clock timers, as
 *     the engine gives them; in a process of that width.
 */
function machine({ clock = false, width = 4 } = {}){
    const memory = new Uint8Array(0x2000);
    let free = 0x1100;
    /** @type {Record<string, { argBytes?: number, sig?: string, handler: (args: number[]) => any }>} */
    const traps = {};
    /** @type {any[]} */
    const created = [];
    /** @type {{ thread: any, result: number }[]} */
    const woken = [];
    /** @type {{ thread: any, reason: string, timed?: { deadline: number, result: number } }[]} */
    const blocked = [];
    /** @type {number[]} */
    const signalled = [];
    /** @type {number[]} */
    const pulsed = [];
    let now = 1000;
    /** @type {any} */
    let current = null;
    /** @type {{ due: number, period: number, fired: ((at: number) => void) | null }[]} */
    const clocks = [];
    const clockDeps = clock ? {
        clockTimer: ()=>{
            const one = { due: 0, period: 0, fired: null };
            clocks.push(one);
            return one;
        },
        /** @param {any} one @param {number} due @param {number} period @param {any} fired */
        armClockTimer: (one, due, period, fired)=>Object.assign(one, { due, period, fired }),
        /** @param {any} one */
        cancelClockTimer: one=>Object.assign(one, { fired: null }),
    } : {};

    const guest = guestOver(memory, width);
    const timers = createTimerService({
        ...clockDeps,
        allocate: bytes=>{
            const at = free;
            free += bytes;
            return at;
        },
        guest,
        register: (name, fn)=>{
            traps[name] = fn;
            return 0x900;
        },
        createThread: options=>{
            const thread = { name: options.name, entry: options.entry };
            created.push(thread);
            return thread;
        },
        currentThread: ()=>current,
        block: (thread, reason, timed)=>blocked.push({ thread, reason, timed }),
        wake: (thread, result)=>{
            woken.push({ thread, result });
            return true;
        },
        park: ()=>PARKED,
        now: ()=>now,
        timeNow: ()=>now,
        setEvent: handle=>signalled.push(handle),
        pulseEvent: handle=>pulsed.push(handle),
    });

    /** What the loop reads out of its record. */
    const record = ()=>({
        entry: guest.ptr(RECORD),
        args: [1, 2, 3, 4, 5].map(i=>guest.ptr(RECORD + i * width)),
    });
    const ask = ()=>{
        current = created[0];
        return traps['<mm-timers>'].handler([RECORD, 0, 0]);
    };
    /** @param {number} ms */
    const tick = ms=>{ now += ms; };

    /**
     * The kernel's clock at `now`: each clock timer due fires, a periodic one
     * moved on to its next boundary.
     */
    const runClock = ()=>{
        for (const one of clocks)
        {
            if (one.fired && one.due <= now)
            {
                const at = one.due;
                const fire = one.fired;
                if (one.period > 0)
                {
                    one.due += (Math.floor((now - one.due) / one.period) + 1) * one.period;
                }
                else
                {
                    one.fired = null;
                }
                fire(at);
            }
        }
    };

    /** What is called next is called by `thread`. @param {any} thread */
    const as = thread=>{ current = thread; };
    /** The next routine due, asked for. */
    const next = ()=>{
        assert.equal(ask(), RUN);
        return record();
    };

    return { as, memory, timers, created, woken, blocked, signalled, pulsed, ask, next, tick,
        clocks, runClock };
}

testAtWidths('a periodic timer makes the thread, fires on its period, re-armed from its due'
    + ' time', width=>{
    const m = machine({ width });
    // dwUser, a pointer's width.
    const user = width === 8 ? 2 ** 32 + 0xbeef : 0xbeef;
    const id = m.timers.set(10, 0x401000, user, 0x0001);
    assert.equal(id, 1);
    assert.equal(m.created.length, 1);
    assert.equal(m.created[0].name, 'winmm-timer');
    assert.equal(/** @type {any} */ (m.created[0]).priority, 15, 'time-critical, as Windows runs it');

    // Not due: the thread parks with the deadline the clock will honour.
    assert.equal(m.ask(), PARKED);
    assert.deepEqual(m.blocked[0].timed, { deadline: 1010, result: 0 });

    // Woken at the deadline: the record names the routine and its arguments.
    m.tick(10);
    assert.deepEqual(m.next(), { entry: 0x401000, args: [1, 0, user, 0, 0] });
    const { entry } = m.created[0];
    const loop = jobLoopCode(0x900, 5, width);
    assert.deepEqual([...m.memory.slice(entry, entry + loop.length)], [...loop]);
    assert.equal(m.timers.diagnostics().fired, 1);

    // Late by five: the next due time is the period from the last, not from now.
    m.tick(15);
    assert.equal(m.ask(), RUN, 'due at 1020, and it is 1025');
    assert.equal(m.ask(), PARKED);
    assert.equal(m.blocked[1].timed?.deadline, 1030);
});

test('a periodic timer behind by more than its period fires once, not once per tick missed', ()=>{
    // A callback slower than its period owed more ticks with every one, and the
    // time-critical thread then took every turn: Delta Force's 33 ms timer was
    // measured 2.3 s behind.
    const m = machine();
    m.timers.set(10, 0x401000, 0, 0x0001);
    m.ask();
    m.tick(10);
    m.ask();
    m.tick(45);
    assert.equal(m.ask(), RUN, 'due at 1020, it is 1055: one call');
    assert.equal(m.ask(), PARKED, 'and not the ones at 1030, 1040 and 1050');
    assert.equal(m.blocked.at(-1)?.timed?.deadline, 1060, 'the next on the same grid');
    assert.equal(m.timers.diagnostics().skipped, 3);
});

test('a one-shot timer fires once, and killing a timer takes it out of the table', ()=>{
    const m = machine();
    const once = m.timers.set(5, 0x402000, 1, 0);
    const later = m.timers.set(50, 0x403000, 2, 0x0001);
    m.tick(5);
    assert.equal(m.next().entry, 0x402000);
    assert.equal(m.timers.diagnostics().armed, 2, 'the one shot stays while its routine runs');
    assert.equal(m.timers.kill(later), 0);
    assert.equal(m.ask(), PARKED, 'the routine returned, and the one shot does not fire again');
    assert.equal(m.timers.diagnostics().armed, 0, 'the one shot is gone');
    assert.equal(m.timers.kill(once), 97, 'TIMERR_NOCANDO: made, and already gone');
    assert.equal(m.timers.kill(1000), 11, 'MMSYSERR_INVALPARAM: never made');
    assert.equal(m.blocked.at(-1)?.timed, undefined, 'nothing armed: parked with no deadline');
});

for (const [kind, flags] of /** @type {const} */ ([['one-shot', 0], ['periodic', 1]]))
{
    test(`a ${kind} timer killed under TIME_KILL_SYNCHRONOUS waits for its routine`, ()=>{
        const TIME_KILL_SYNCHRONOUS = 0x100;
        const m = machine();
        const id = m.timers.set(5, 0x402000, 1, flags | TIME_KILL_SYNCHRONOUS);
        const other = m.timers.set(500, 0x403000, 1, TIME_KILL_SYNCHRONOUS);
        m.tick(5);
        assert.equal(m.next().entry, 0x402000, 'handed to the timer thread, not returned yet');
        m.as('program');
        assert.equal(m.timers.kill(other), 0, 'one whose routine is not running, at once');
        assert.equal(m.timers.kill(id), PARKED);
        assert.equal(m.blocked.at(-1)?.thread, 'program');
        assert.equal(m.woken.length, 0);
        assert.equal(m.ask(), PARKED, 'returned, and it fires no more');
        assert.deepEqual(m.woken, [{ thread: 'program', result: 0 }], 'TIMERR_NOERROR then');
        assert.equal(m.timers.diagnostics().armed, 0);
    });
}

test('a timer killed without TIME_KILL_SYNCHRONOUS is not waited for', ()=>{
    const m = machine();
    const id = m.timers.set(5, 0x402000, 1, 1);
    m.tick(5);
    m.next();
    m.as('program');
    assert.equal(m.timers.kill(id), 0);
});

test('a one-shot routine may kill its own timer', ()=>{
    // winmm's timer tests call timeKillEvent from the callback, one shot and
    // TIME_KILL_SYNCHRONOUS, and expect TIMERR_NOERROR.
    const m = machine();
    const once = m.timers.set(5, 0x402000, 1, 0x100);
    m.tick(5);
    assert.equal(m.next().entry, 0x402000);
    assert.equal(m.timers.kill(once), 0, 'still its timer while the routine runs');
    assert.equal(m.ask(), PARKED);
});

test('sixteen timers may be armed at once, and the seventeenth is refused', ()=>{
    const m = machine();
    const made = Array.from({ length: 20 }, ()=>m.timers.set(10000, 0x2040, 0, 0x0010));
    assert.ok(made.slice(0, 16).every(id=>id !== 0));
    assert.deepEqual(made.slice(16), [0, 0, 0, 0]);
    assert.equal(m.timers.kill(made[0]), 0);
    assert.notEqual(m.timers.set(10000, 0x2040, 0, 0x0010), 0, 'room again once one is killed');
});

test('a new timer wakes a parked thread so it looks at the table again', ()=>{
    const m = machine();
    m.timers.set(100, 0x401000, 0, 0x0001);
    m.ask();
    assert.equal(m.woken.length, 0);
    m.timers.set(5, 0x404000, 0, 0);
    assert.equal(m.woken.length, 1, 'parked for 100 ms, and something is due in 5');
    assert.equal(m.woken[0].result, 0, 'nothing to run: the loop asks again');
});

test('the event forms signal or pulse the event and never call into the guest', ()=>{
    const m = machine();
    m.timers.set(1, 0x2040, 0, 0x0010);
    m.timers.set(1, 0x2044, 0, 0x0020);
    m.tick(1);
    assert.equal(m.ask(), PARKED, 'both settled on the host; nothing left to call');
    assert.deepEqual(m.signalled, [0x2040]);
    assert.deepEqual(m.pulsed, [0x2044]);
});

test('a bad delay or a null routine is refused with no timer made', ()=>{
    const m = machine();
    assert.equal(m.timers.set(0, 0x401000, 0, 0), 0);
    assert.equal(m.timers.set(10, 0, 0, 0), 0);
    assert.equal(m.created.length, 0);
});

test('an event the engine sets is set at a tick only while its condition holds, and each tick\'s'
    + ' lateness is counted', ()=>{
    // WASAPI's engine sets a stream's event as it takes a period: the timer
    // ticks, and the stream says whether there is an event to set.
    const m = machine();
    let open = false;
    m.timers.set(10, 0x77, 0, 0x0001 | 0x0010, ()=>open);
    m.ask();
    m.tick(10);
    m.ask();
    assert.deepEqual(m.signalled, [], 'the tick came; its condition did not hold');
    open = true;
    m.tick(13);
    m.ask();
    assert.deepEqual(m.signalled, [0x77], 'the next tick, with it holding: set');
    const late = m.timers.diagnostics().late;
    assert.equal(late.under1, 1, 'the first tick on time');
    assert.equal(late.under5, 1, 'the second three milliseconds late');
    assert.equal(late.worstMs, 3);
});

test('with the kernel\'s clock, an event timer is fired by it on the host, needing no thread', ()=>{
    // Left to the timer thread, a tick waited for the thread to be given the
    // processor; the clock fires it at the turn it comes due.
    const m = machine({ clock: true });
    let open = true;
    const periodic = m.timers.set(5, 0x77, 0, 0x0001 | 0x0010, ()=>open);
    m.timers.set(3, 0x78, 0, 0x0020);
    assert.equal(m.created.length, 0, 'no timer thread made');
    m.tick(5);
    m.runClock();
    assert.deepEqual(m.signalled, [0x77], 'set at its tick');
    assert.deepEqual(m.pulsed, [0x78], 'the one shot pulsed');
    open = false;
    m.tick(5);
    m.runClock();
    assert.deepEqual(m.signalled, [0x77], 'not while its condition does not hold');
    open = true;
    m.tick(7);
    m.runClock();
    assert.deepEqual(m.signalled, [0x77, 0x77]);
    assert.equal(m.timers.diagnostics().late.under5, 2, 'it and the one shot two milliseconds late,'
        + ' counted');
    assert.equal(m.timers.kill(periodic), 0);
    m.tick(5);
    m.runClock();
    assert.deepEqual(m.signalled, [0x77, 0x77], 'killed: fired no more');
    m.timers.set(5, 0x79, 0, 0x0010);
    assert.equal(m.clocks.length, 2, 'the clock timers of timers gone are armed again');
    assert.equal(m.timers.diagnostics().armed, 1, 'the one shot left the table when it fired');
});
