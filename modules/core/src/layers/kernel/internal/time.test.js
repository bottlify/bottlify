/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createClock, createHostClock } from './time.js';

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

test('time spent in our code is credited to the guest', ()=>{
    const host = fakeHostClock();
    const clock = createClock({ now: host.now });

    clock.suspend();
    host.pass(5); // a trap handler runs for 5 ms of wall time
    assert.equal(clock.resume(), 5);

    // Without this the guest would conclude the interval took nothing at all,
    // and a program pacing itself by elapsed time speeds up.
    assert.equal(clock.virtualTime(), 5);
});

test('a very short interval is not worth crediting', ()=>{
    const host = fakeHostClock();
    const clock = createClock({ now: host.now, floorMs: 0.5 });

    clock.suspend();
    host.pass(0.1);
    assert.equal(clock.resume(), 0, 'sub-millisecond noise on every trap would drift the clock');
    assert.equal(clock.virtualTime(), 0);
    assert.equal(clock.diagnostics().ignored, 1);
});

test('a long stall is credited, but capped', ()=>{
    const host = fakeHostClock();
    const clock = createClock({ now: host.now, ceilingMs: 16 });

    clock.suspend();
    host.pass(1000); // something on the host took a whole second
    assert.equal(clock.resume(), 16, 'the guest is told about 16 ms, not 1000');

    // Handing over the whole second would make one frame look a thousand times
    // slower than any real one, and code that scales by elapsed time reacts to
    // that violently.
    assert.equal(clock.virtualTime(), 16);
    assert.equal(clock.diagnostics().capped, 1);
});

test('resuming without suspending credits nothing', ()=>{
    const clock = createClock({ now: fakeHostClock().now });
    assert.equal(clock.resume(), 0);
    assert.equal(clock.virtualTime(), 0);
});

test('diagnostics show the two clocks side by side', ()=>{
    const host = fakeHostClock();
    const clock = createClock({ now: host.now, ceilingMs: 16 });

    clock.advance(32);
    clock.suspend();
    host.pass(100);
    clock.resume();

    const diag = clock.diagnostics();
    assert.equal(diag.virtualMs, 48, '32 of guest time plus a capped 16');
    assert.equal(diag.wallMs, 100);
    assert.equal(diag.capped, 1,
        'capping often means the host stalls longer than the guest can be told');
});

test('a wait nobody has to sit through is skipped, but never past real time', ()=>{
    // The machine may catch up with the host's clock and must not overtake it.
    // Overtaking makes the program's own clock run fast: animations play at
    // several times their speed, and it asks a real sound device for far more
    // audio than the device can drain.
    let host = 1000;
    const clock = createClock({ now: ()=>host });

    host += 40;
    assert.equal(clock.skipTo(25), 25, 'a deadline the host has already passed');
    assert.equal(clock.virtualTime(), 25);

    assert.equal(clock.skipTo(500), 15, 'and only as far as the host has got');
    assert.equal(clock.virtualTime(), 40);

    assert.equal(clock.skipTo(500), 0, 'with nothing left, the machine has to wait');
    assert.equal(clock.diagnostics().overtaken, 1, 'and says it refused');
    assert.equal(clock.diagnostics().skippedMs, 40);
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
