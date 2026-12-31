/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commandSlot, runCommands } from '../d3d9/commands.js';
import { D3DRS } from '../d3d8/constants.js';
import { RingTally, ringPlay } from './ring-tally.js';

const SET = commandSlot('SetRenderState');
/** Two calls, as the ring carries them. */
const RECORDS = new Uint8Array(new Uint32Array([SET, 16, D3DRS.LIGHTING, 1,
    SET, 16, D3DRS.LIGHTING, 0]).buffer);

/** A tally on a clock of the test's own, and what a call and the parts of a run take on it. */
const clocked = ()=>{
    let time = 100;
    const tally = new RingTally(()=>time);
    const pass = (/** @type {number} */ ms)=>{
        time += ms;
    };
    const run = (within = ()=>{})=>{
        tally.finding();
        pass(1);
        tally.making();
        const made = runCommands({ SetRenderState: ()=>{
            pass(2);
            within();
            return 0;
        } }, RECORDS, [], assert.fail);
        pass(5);
        tally.handed();
        return made;
    };
    return { tally, pass, run };
};

test('a tally tells what asked for the ring, and what a run spent on each part of it', ()=>{
    const { tally, pass, run } = clocked();
    assert.deepEqual(ringPlay(true, tally), [], 'nothing before');
    let calls = 40;
    for (const why of ['Present', 'the drain between turns', 'the drain between turns'])
    {
        tally.played(why, ()=>{
            calls += run();
        }, ()=>calls);
    }
    // A question with nothing in the ring plays none, and is one all the same.
    ['GetTransform', 'Present', 'GetTransform'].forEach(why=>tally.crossed(why));
    [['none', false], ['none', false], ['vertices', true], ['none', false]].forEach(
        ([written, fed])=>tally.drew(/** @type {string} */ (written), fed === true));
    pass(970);
    assert.deepEqual(tally.figures(), { ms: 1000, runs: 3, objectsMs: 3, playMs: 12, recordMs: 15,
        asked: { Present: { plays: 1, calls: 2, ms: 10 },
            'the drain between turns': { plays: 2, calls: 4, ms: 20 } },
        crossings: { GetTransform: 2, Present: 1 },
        draws: { none: 3, vertices: 1 }, unfed: { none: 3, vertices: 0 },
        // The first run in sixteen is the timed one.
        kinds: { SetRenderState: { calls: 6, timed: 2, timedMs: 4 } } });
    const lines = ringPlay(undefined, tally);
    assert.match(lines[0], /over 1\.0 s, a second: 3\.0 runs, objects found 3\.0 ms, calls made 12/);
    assert.match(lines[1], /played for the drain between turns: 2\.0 plays, 4\.0 calls, 20\.0 ms/);
    assert.equal(lines[3], '  came to the engine, a second: GetTransform 2.0, Present 1.0');
    assert.equal(lines[4], '  draws from buffers, a second: 4.0, by which the program may be'
        + ' writing: none 75.0 %, vertices 25.0 %');
    assert.equal(lines[5], '  of all of them, from none locked or written since the last draw:'
        + ' none 75.0 %, vertices 0.0 %');
    assert.match(lines[6], /SetRenderState: 6\.0 calls, 2000\.00 us each \(2 timed\), 12\.0 ms/);
    assert.equal(ringPlay(false, tally).length, 7, 'the last lines as it stops');
    assert.deepEqual(ringPlay(undefined, tally), []);
});

test('a run made inside another is in that one\'s time, and counted once', ()=>{
    const { tally, run } = clocked();
    ringPlay(true, tally);
    let inner = 0;
    run(()=>{
        if (inner++ === 0)
        {
            run();
        }
    });
    const { runs, objectsMs, playMs, recordMs, kinds } = tally.figures();
    // Inside the outer's first call: 1 to find, 2 calls of 2, 5 to record.
    assert.deepEqual([runs, objectsMs, playMs, recordMs], [1, 1, 14, 5]);
    assert.equal(kinds.SetRenderState.calls, 4);
});

test('off, a tally hears of no run, and one that told of nothing says so', ()=>{
    const { tally, run } = clocked();
    assert.equal(run(), 2);
    assert.equal(tally.figures().runs, 0);
    assert.deepEqual(ringPlay(true, tally), []);
    assert.match(ringPlay(undefined, tally)[0], /not measured \(no run in 0\.0 s\)/);
    // A run no tally was told of, as the graphics worker's: not counted as this ring's.
    runCommands({ SetRenderState: ()=>0 }, RECORDS, [], assert.fail);
    assert.deepEqual(tally.figures().kinds, {});
});
