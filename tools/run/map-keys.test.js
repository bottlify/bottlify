/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { KNOWN, countKeys, keysOf, linesOf } from './map-keys.mjs';
import { placeOf } from './map-keys-place.mjs';

const known = /** @type {[string, number][]} */ ([
    ['Map new churnKnown tools/run/map-keys-run.mjs:40', KNOWN],
    ['Map gone churnKnown tools/run/map-keys-run.mjs:41', KNOWN]]);

test('a thread\'s keys are a step\'s, the stand-in GPU\'s and those made on purpose left out', ()=>{
    const threads = keysOf([
        { name: 'engine', last: true, again: 40, counted: [...known, ['Set new f a.js:1', 20]] },
        { name: 'worker.js', last: true, again: 0, counted: [['Map new g b.js:2', 5],
            ['Map gone g b.js:3', 10],
            ['Map new draw modules/core/fake-device.fixture.js:9', 500]] },
        { name: 'asleep.js', last: false, again: 0, counted: [] }], 10);
    assert.deepEqual(threads.map(({ name, made, gone, again })=>[name, made, gone, again]),
        [['engine', 2, 0, 4], ['worker.js', 0.5, 1, 0], ['asleep.js', 0, 0, 0]]);
    const lines = linesOf(threads, 1);
    assert.match(lines[3], /1\.00 {2}Map gone g b\.js:3/, 'the most first');
    assert.match(/** @type {string} */ (lines.at(-1)), /asleep\.js: not measured/);
});

test('a counter that did not see what was made on purpose measures nothing', ()=>{
    const blind = { name: 'engine', last: true, again: 0, counted: [] };
    assert.throws(()=>keysOf([blind], 10), /not measured/);
    assert.throws(()=>keysOf([{ ...blind, counted: known.slice(1) }], 10), /not measured/);
    assert.throws(()=>keysOf([{ ...blind, counted: known }], 0), /not measured: 0 steps/);
});

test('a place is the caller\'s, through a constructor given a list', ()=>{
    const counter = 'file:///x/tools/run/map-keys.preload.mjs';
    const stack = ['Error', `    at note (${counter}:1:1)`, `    at sets.add (${counter}:2:1)`,
        '    at new Set (<anonymous>)', '    at bandsOf (file:///x/modules/core/src/a.js:12:3)'];
    assert.equal(placeOf(stack.join('\n'), counter), 'new Set < bandsOf modules/core/src/a.js:12');
    assert.equal(placeOf(['Error', '    at file:///x/node_modules/@bottlify/cellar/src/b.js:4:1']
        .join('\n'), counter), '(anonymous) cellar/src/b.js:4');
    assert.equal(placeOf('Error', counter), '(no script)');
});

test('a run counts on the engine\'s thread and on the graphics worker', { timeout: 120_000 }, ()=>{
    const { steps, threads } = countKeys('gl', { settle: 4, seconds: 1 });
    assert.ok(steps > 0);
    const worker = threads.find(({ name })=>name.includes('graphics'));
    assert.ok(worker && !worker.silent && worker.again > 0, 'the worker told what it set');
});
