/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The guest's clock in Rust (`time.js`) against the one in JavaScript (`time.fixture.js`): seeded
 * runs of everything that moves it or asks it, over the machine's clock and over one of its own,
 * with a date and without, in memories of both widths.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { PARTS, sourceDigest } from '../../../../scripts/build-rust-bytes.mjs';
import { random } from '../../../../../cork/src/testing/frame-programs.js';
import { createClock, machineNow } from './time.js';
import { clockInJavaScript } from './time.fixture.js';
import { SOURCE_SHA256 } from './clock.bytes.js';

test('the modules are of their source', ()=>{
    assert.equal(SOURCE_SHA256, sourceDigest(PARTS.clock), 'run build-rust-bytes.mjs');
});

for (const [name, limit] of /** @type {const} */ ([['a memory32', undefined],
    ['a memory64', 2 ** 33]]))
{
    for (const machine of [true, false])
    {
        test(`seeded moves of ${machine ? 'the machine\'s clock' : 'a clock of its own'} tell what`
            + ` they told in JavaScript, in ${name}`, async t=>{
            const run = await createMemory({ memory: { hot: 4 << 20,
                ...limit === undefined ? {} : { limit } } });
            t.after(()=>run.close());
            let hostMs = 1000;
            let date = 0;
            t.mock.method(performance, 'now', ()=>hostMs);
            const met = { moved: 0, refused: 0, held: 0, capped: 0, dates: 0 };
            for (const seed of [1, 2, 3, 4, 5, 6, 7, 8])
            {
                const below = random(seed);
                const part = ()=>below(1 << 20) / (1 << 20);
                hostMs = 1000 + part();
                date = 1.76e12 + part() * 1000;
                const now = machine ? machineNow : ()=>hostMs;
                const how = { now, date: seed % 2 ? ()=>date : null };
                const ours = createClock({ run, ...how });
                const theirs = clockInJavaScript(how);
                /** @type {[number[][], number[][]]} */
                const [heard, expected] = [[], []];
                ours.whenMoved(times=>void heard.push([times[0], times[1], times[2]]));
                theirs.whenMoved(times=>void expected.push([times[0], times[1], times[2]]));
                const credits = [ours.creditFrom(now, 250), theirs.creditFrom(now, 250)];
                for (let step = 0; step < 4000; step++)
                {
                    const pass = [0, part() / 1000, part() * 3, part() * 400][below(4)];
                    hostMs += pass;
                    // A sleep the counter has not, a date set back, one moved under a second.
                    date += pass + (below(200) ? 0 : [3_600_000, -86_400_000.5, 900][below(3)]);
                    const said = `seed ${seed}, step ${step}`;
                    const what = below(8);
                    const before = theirs.virtualTime();
                    if (what < 3)
                    {
                        /** @type {Parameters<typeof credits[0]>[]} */
                        const ways = [[], [Infinity], [undefined, false],
                            [undefined, true, false], [0], [5]];
                        const args = ways[below(6)];
                        credits[0](...args);
                        credits[1](...args);
                        met.capped += theirs.virtualTime() - before === 250 ? 1 : 0;
                    }
                    else if (what === 3)
                    {
                        const ms = [0, part(), part() * 50][below(3)];
                        ours.advance(ms);
                        theirs.advance(ms);
                    }
                    else if (what === 4)
                    {
                        const to = before + [part() * 2, part() * 300, -5, Infinity][below(4)];
                        const moved = theirs.skipTo(to);
                        assert.equal(ours.skipTo(to), moved, said);
                        met[moved ? 'moved' : theirs.heldBack() ? 'held' : 'refused']++;
                    }
                    else if (what === 5)
                    {
                        ours.guestRan();
                        theirs.guestRan();
                    }
                    else if (what === 6)
                    {
                        ours.hostAnswered();
                        theirs.hostAnswered();
                    }
                    else
                    {
                        const epoch = theirs.wallClock() - before;
                        assert.equal(ours.wallClock(), epoch + before, said);
                        met.dates++;
                    }
                    assert.equal(ours.virtualTime(), theirs.virtualTime(), said);
                    assert.equal(ours.heldBack(), theirs.heldBack(), said);
                    assert.deepEqual(heard, expected, said);
                    heard.length = expected.length = 0;
                }
                assert.deepEqual(ours.diagnostics(), theirs.diagnostics());
                ours.dispose();
            }
            for (const [which, times] of Object.entries(met))
            {
                assert.ok(times > 50, `${which}: met ${times} times`);
            }
        });
    }
}

test('a clock given back moves no more and still says what it said', async t=>{
    const run = await createMemory({ memory: { hot: 4 << 20 } });
    t.after(()=>run.close());
    let hostMs = 1000;
    const clock = createClock({ run, now: ()=>hostMs });
    const credit = clock.creditFrom(()=>hostMs, 250);
    hostMs += 20;
    credit();
    const cells = /** @type {Float64Array} */ (clock.reading());
    clock.dispose();
    const was = cells.slice();
    hostMs += 20;
    credit();
    clock.advance(5);
    assert.equal(clock.skipTo(1000), false);
    assert.equal(clock.virtualTime(), 20);
    assert.equal(clock.wallClock(), 1020);
    assert.deepEqual(cells.slice(), was, 'its place is another\'s now');
});
