/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test, after as afterAll } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { bytesMadeIn } from '../../graphics/opengl/allocation-by-file.fixture.js';
import { createClock as clockOf, createHostClock } from './time.js';

const run = await createMemory({ memory: { hot: 4 << 20 } });
afterAll(()=>run.close());
/** @param {Omit<Parameters<typeof clockOf>[0], 'run'>} how */
const createClock = how=>clockOf({ run, ...how });

/** A host clock we control, so intervals are exact rather than approximate. */
function fakeHostClock(){
    let ms = 1000;
    return {
        now: ()=>ms,
        /** @param {number} by */
        pass: by=>{
            ms += by;
        },
    };
}

test('the guest clock advances with the guest', ()=>{
    const clock = createClock({ now: fakeHostClock().now });
    clock.advance(16);
    clock.advance(16);
    assert.equal(clock.virtualTime(), 32);
});

test('all mirrors read the same uptime and date through a host clock adjustment', ()=>{
    const host = fakeHostClock();
    const clock = createClock({ now: host.now, date: host.now });
    const first = clock.reading();
    assert.equal(first[0], 0);
    assert.equal(first[1], 1000);
    let mirrors = 0;
    for (let at = 0; at < 2; at++)
    {
        clock.whenMoved(times=>{
            assert.equal(times, first);
            assert.equal(times[0], clock.virtualTime());
            assert.equal(times[1], clock.wallClock());
            mirrors++;
        });
    }
    clock.advance(0.75);
    assert.equal(first[1], 1000.75);
    host.pass(30_000);
    clock.advance(100);
    assert.equal(first[0], 100.75);
    // The host's to the tick: the date and the uptime go on moving at the same ones.
    assert.equal(first[1], 30_999.75);
    assert.equal(mirrors, 4);
});

test('each wall interval moves the guest once, capped except for an intentional wait', ()=>{
    const host = fakeHostClock();
    const clock = createClock({ now: host.now });
    host.pass(30);
    const credit = clock.creditFrom(host.now, 250);
    /** @type {number[]} */
    const told = [];
    clock.whenMoved(()=>told.push(clock.virtualTime()));
    host.pass(3.125);
    credit();
    host.pass(4);
    credit();
    credit();
    host.pass(2000);
    credit();
    host.pass(2000);
    credit(Infinity);
    host.pass(-10);
    credit();
    assert.deepEqual(told, [3.125, 7.125, 257.125, 2257.125]);
});

test('diagnostics show the two clocks side by side', ()=>{
    const host = fakeHostClock();
    const clock = createClock({ now: host.now });
    clock.advance(32);
    host.pass(100);
    const diag = clock.diagnostics();
    assert.equal(diag.virtualMs, 32);
    assert.equal(diag.wallMs, 100);
});

test('a wait nobody has to sit through is skipped, but never past real time', ()=>{
    // The machine may catch up with the host's clock and must not overtake it.
    // Overtaking makes the program's own clock run fast: animations play at
    // several times their speed, and it asks a real sound device for far more
    // audio than the device can drain.
    let host = 1000;
    const clock = createClock({ now: ()=>host });

    host += 40;
    assert.equal(clock.skipTo(25), true, 'a deadline the host has already passed');
    assert.equal(clock.virtualTime(), 25);

    assert.equal(clock.skipTo(500), true, 'and only as far as the host has got');
    assert.equal(clock.virtualTime(), 40);

    assert.equal(clock.skipTo(500), false, 'with nothing left, the machine has to wait');
    assert.equal(clock.diagnostics().overtaken, 1, 'and says it refused');
    assert.equal(clock.diagnostics().skippedMs, 40);
});

test('the system time moves at the ticks the milliseconds since boot do', ()=>{
    // A wait of 50 ms ends at a tick: by a system time that moved between two it was 49.
    let host = 1000.7;
    let date = 1000.7;
    const clock = createClock({ now: ()=>host, date: ()=>date });
    const apart = ()=>Math.floor(clock.wallClock()) - Math.floor(clock.virtualTime());
    const before = apart();
    for (let step = 0; step < 40; step++)
    {
        host += 0.3;
        clock.advance(0.3);
        assert.equal(apart(), before, `at ${clock.virtualTime()}`);
    }
    // Nor after the date is held to the host's, set by a fraction too.
    date += 5000.4;
    clock.advance(150);
    const after = apart();
    assert.ok(Math.abs(clock.wallClock() - date) <= 1, 'the host\'s date to a tick');
    assert.ok(after > before + 4000);
    for (let step = 0; step < 40; step++)
    {
        clock.advance(0.3);
        assert.equal(apart(), after);
    }
});

test('a wait is not skipped before the host had a turn to answer the program in', ()=>{
    let host = 1000;
    const clock = createClock({ now: ()=>host });
    host += 300;
    clock.guestRan();
    assert.equal(clock.skipTo(1), true, 'what is left of a millisecond passes');
    assert.equal(clock.heldBack(), false);
    assert.equal(clock.skipTo(200), false);
    assert.equal(clock.virtualTime(), 1);
    assert.equal(clock.heldBack(), true, 'the caller gives the host its turn');
    clock.hostAnswered();
    assert.equal(clock.heldBack(), false);
    assert.equal(clock.skipTo(200), true);
    assert.equal(clock.virtualTime(), 200);
    assert.equal(clock.diagnostics().heldJumps, 1);
});

test('the machine\'s clock has fractions of a millisecond and is not set back with the date', t=>{
    const { now } = createHostClock(()=>null);
    const at = now();
    assert.ok(at > Date.UTC(2026, 0), 'milliseconds since 1970');
    t.mock.method(Date, 'now', ()=>0);
    let last = at;
    let finer = false;
    for (let looks = 0; looks < 1e7 && !finer; looks++)
    {
        const next = now();
        assert.ok(next >= last);
        finer = next > last && next - last < 1;
        last = next;
    }
    assert.ok(finer, 'two answers less than a millisecond apart');
});

test('the guest\'s date is the host\'s again after a sleep not counted, or a date set',
    ()=>{
        const host = { counter: 1_000_000, date: 1_000_000 };
        const clock = createClock({ now: ()=>host.counter, date: ()=>host.date });
        /** @param {number} counted @param {number} [slept] */
        const pass = (counted, slept = 0)=>{
            host.counter += counted;
            host.date += counted + slept;
            clock.advance(counted);
        };
        assert.equal(clock.wallClock(), 1_000_000);
        pass(500, 900);
        assert.equal(clock.wallClock(), 1_000_500, 'under a second off: carried by guest time');
        pass(200, 3_600_000);
        assert.equal(clock.wallClock(), host.date, 'an hour asleep');
        assert.equal(clock.virtualTime(), 700, 'which no counter has');
        pass(150);
        assert.equal(clock.wallClock(), host.date, 'and on from there');
        pass(200, -86_400_000);
        assert.equal(clock.wallClock(), host.date, 'the date set back a day');
        assert.equal(clock.virtualTime(), 1050, 'the counters never back');
        const alone = createClock({ now: ()=>host.counter });
        host.date += 10_000;
        alone.advance(500);
        assert.equal(alone.wallClock(), host.counter + 500, 'with no date to hold to');
    });

test('a turn credited from the machine\'s clock hands no fraction from call to call', async()=>{
    // Each fraction handed over is a number made where the call is not inlined; it was 51 bytes.
    const TURNS = 10_000;
    const { now, date } = createHostClock(()=>null);
    const clock = createClock({ now, date });
    const heard = new Float64Array(1);
    clock.whenMoved(times=>{
        heard[0] = times[0];
    });
    const credit = clock.creditFrom(now, 250);
    const made = await bytesMadeIn('internal/time.js', ()=>{
        for (let turn = 0; turn < TURNS; turn++)
        {
            credit();
        }
    }, { windows: 4 });
    assert.ok(made / TURNS < 24, `${made / TURNS} bytes a turn`);
    assert.ok(heard[0] > 0);
});

test('a credit not told is heard of by the mirrors with the next one, moved further or not', ()=>{
    let at = 1000;
    const clock = createClock({ now: ()=>at });
    /** @type {number[]} */
    const heard = [];
    clock.whenMoved(times=>void heard.push(times[0]));
    const credit = clock.creditFrom(()=>at, 250);
    at += 2;
    credit(undefined, true, false);
    assert.equal(clock.virtualTime(), 2, 'the clock itself has moved');
    assert.deepEqual(heard, []);
    credit();
    assert.deepEqual(heard, [2]);
    credit();
    assert.deepEqual(heard, [2], 'and nothing is owed any more');
});
