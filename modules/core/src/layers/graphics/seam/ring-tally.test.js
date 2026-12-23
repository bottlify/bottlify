/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commandSlot, played, runCommands } from '../d3d9/commands.js';
import { D3DRS } from '../d3d8/constants.js';
import { WINDOW_MS, createRingTally, ringLines } from './ring-tally.js';

test('a window tells what asked for the ring, and what a run spent on each part of it', ()=>{
    let clock = 5;
    const counts = { ms: 100, kinds: { Draw: { calls: 7, timed: 3, timedMs: 1 },
        Set: { calls: 9, timed: 0, timedMs: 0 } } };
    const tally = createRingTally(()=>structuredClone(counts), ()=>clock);
    /** @param {string} why @param {number} calls */
    const play = (why, calls)=>{
        const began = tally.begin();
        tally.run(clock, clock + 1, clock + 6);
        counts.ms += 3;
        counts.kinds.Draw.calls += calls;
        counts.kinds.Draw.timed += 1;
        counts.kinds.Draw.timedMs += 0.5;
        clock += 8;
        tally.end(why, calls, began);
    };
    play('Present', 10);
    play('the drain between turns', 20);
    play('the drain between turns', 30);
    assert.equal(tally.figures(), null, 'no window is over');
    clock = 5 + WINDOW_MS;
    play('Lock', 99);
    const figures = /** @type {any} */ (tally.figures());
    assert.deepEqual(figures, { ms: WINDOW_MS, runs: 3, objectsMs: 3, playMs: 9, recordMs: 6,
        asked: { Present: { plays: 1, calls: 10, ms: 8 },
            'the drain between turns': { plays: 2, calls: 50, ms: 16 } },
        // The kind no call was made of is not told.
        kinds: [{ name: 'Draw', calls: 60, timed: 3, timedMs: 1.5 }] },
    'and none of the play that closed it');
    const lines = ringLines(figures);
    assert.match(lines[0], /^command ring over 30\.0 s, a second: 0\.1 runs/);
    assert.match(lines[1], /played for the drain between turns: 0\.1 plays, 1\.7 calls, 0\.5 ms/);
    assert.match(lines[3], /Draw: 2\.0 calls, 500\.00 us each \(3 timed\), 1\.0 ms/);
});

test('a kind no run timed says so, rather than that it took nothing', ()=>{
    const lines = ringLines({ ms: 1000, runs: 1, objectsMs: 0, playMs: 0, recordMs: 0, asked: {},
        kinds: [{ name: 'Set', calls: 4, timed: 0, timedMs: 0 }] });
    assert.match(lines[1], /Set: 4\.0 calls, time not measured/);
});

test('a command set counts every call it makes, and times one run in sixteen', ()=>{
    const records = new Uint32Array([commandSlot('SetRenderState'), 16, D3DRS.LIGHTING, 1,
        commandSlot('SetRenderState'), 16, D3DRS.LIGHTING, 0]);
    const bytes = new Uint8Array(records.buffer);
    const before = played().kinds.SetRenderState;
    for (let run = 0; run < 32; run++)
    {
        assert.equal(runCommands({ SetRenderState: ()=>0 }, bytes, [], assert.fail), 2);
    }
    const after = played();
    assert.equal(after.kinds.SetRenderState.calls - before.calls, 64);
    assert.equal(after.kinds.SetRenderState.timed - before.timed, 4);
    assert.ok(after.ms > 0);
});
