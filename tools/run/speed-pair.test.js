/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { repeatable, speedOf, verdict } from './speed-pair.mjs';

/** Frames of 10 M instructions, a guest's ms each. @param {(n: number) => number} guest */
const frames = guest=>Array.from({ length: 1000 }, (_, n)=>({ startedAt: n * 100, ms: guest(n) + 2,
    byKind: { guest: guest(n), host: 2 }, notes: { instructions: 1e7 } }));

test('a run\'s speed is that of its quickest frames, whatever disturbed the others', ()=>{
    const quiet = speedOf(frames(()=>16), 0);
    assert.deepEqual([quiet.tenth, quiet.quarter, quiet.frameMs, quiet.work], [1.6, 1.6, 18, 10]);
    const disturbed = speedOf(frames(n=>(n % 3 === 0 ? 16 : 40)), 0);
    assert.deepEqual([disturbed.tenth, disturbed.quarter], [1.6, 1.6]);
    assert.equal(disturbed.frameMs, 42);
    const idle = { startedAt: 5e4, ms: 1, byKind: { guest: 0.1, host: 0 }, notes: {} };
    assert.equal(speedOf([...frames(()=>16), idle], 0).frames, 999, 'one that waits is no work');
    assert.throws(()=>speedOf(frames(()=>16), 90_000), /not measured: 99 working frames past 90 s/);
});

test('a difference is told past what one tree gives against itself, in every round', ()=>{
    const speed = (/** @type {number} */ by)=>speedOf(frames(()=>16 * by), 0);
    const last = (/** @type {number[]} */ ...by)=>verdict(by.map(one=>
        ({ a: speed(1), b: speed(one) }))).at(-1);
    assert.match(last(1.1, 1.08) ?? '', /^B's CODE IS SLOWER, \+8 % an instruction/);
    assert.match(last(0.9) ?? '', /^B's CODE IS FASTER, -10 %/);
    assert.match(last(1.02) ?? '', /^NOT TOLD APART/);
    assert.match(last(1.1, 1.01) ?? '', /^NOT TOLD APART/, 'the rounds do not agree');
    const near = verdict([{ a: speed(1), b: speed(1.02) }]);
    assert.ok(near.slice(0, 4).every(line=>/: not told apart$/.test(line)), 'no number of it');
});

test('a run goes on by the guest\'s clock, with the settings it was given kept', ()=>{
    const flags = repeatable(['doom3', '--cork-config', '{"madeLog":true}', '--memory', '512'],
        { oneRun: false });
    const json = (/** @type {string} */ flag)=>JSON.parse(flags[flags.indexOf(flag) + 1]);
    assert.deepEqual(json('--cork-config'), { clock: 'virtual', oneRun: false, madeLog: true });
    assert.deepEqual(json('--audio-config'), { drained: false });
    assert.deepEqual(json('--graphics-config'), { maxFrameLatency: 0 });
    assert.deepEqual(flags.slice(0, 3), ['doom3', '--memory', '512']);
});
