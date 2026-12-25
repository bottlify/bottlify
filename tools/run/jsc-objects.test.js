/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { objectLines, slopeLines, slopeOf, stepOf } from './jsc-objects.mjs';

const TOOL = fileURLToPath(new URL('./jsc-objects.mjs', import.meta.url));
const place = (/** @type {string} */ kind, /** @type {number} */ line,
    /** @type {number} */ count)=>
    ({ kind, file: 'a.js', line, name: 'one {b}', count });
const run = { calls: 4000, turns: 9, frames: 0, megabytes: 0, runs: 0, seconds: 2, bytes: 8192,
    made: { JSLexicalEnvironment: 8000, Map: 40, Set: 0 },
    places: [place('JSLexicalEnvironment', 7, 2000), place('Map', 9, 40),
        place('JSLexicalEnvironment', 3, 10000)] };

test('a run is told a step: every kind, then the places of those asked for by count', ()=>{
    assert.deepEqual(objectLines('files', run, ['JSLexicalEnvironment'], 5), [
        'files, 4 steps in 2.0 s, 2.0 KB a 1000 calls, objects: '
            + 'JSLexicalEnvironment 2000.0, Map 10.0',
        '  JSLexicalEnvironment: made 2000.0, by place 3000.0',
        '   2500.00  a.js:3 one {b}', '    500.00  a.js:7 one {b}']);
    assert.deepEqual(objectLines('files', run, ['all'], 2).slice(1), [
        '  by file, KB, the bytes of each reckoned by its kind:', '    164.53  a.js', '  by place:',
        '    136.72  2500.0 JSLexicalEnvironment a.js:3 one {b}',
        '     27.34  500.0 JSLexicalEnvironment a.js:7 one {b}']);
    assert.deepEqual(stepOf({ ...run, runs: 1 }), { name: 'a run', steps: 1 });
    assert.deepEqual(stepOf({ ...run, megabytes: 16 }), { name: 'a MB read', steps: 16 });
    assert.deepEqual(stepOf({ ...run, frames: 20 }), { name: 'a frame', steps: 20 });
});

test('a program that made no step, and a Bun that is not there, are not measured', ()=>{
    assert.deepEqual(objectLines('files', { ...run, calls: 0, turns: 0 }, ['Map'], 5),
        ['files: not measured, the program made no step']);
    const { status, stderr } = spawnSync(process.execPath, [TOOL], { encoding: 'utf8' });
    assert.equal(status, 1);
    assert.match(stderr, /^not measured: --bun PATH/);
});

test('a slope is what a MB makes by the medians, and two roots differ only past their rounds', ()=>{
    const side = (/** @type {string} */ root, /** @type {number[]} */ slopes)=>({ root,
        rounds: slopes.map(each=>({ short: (5000 + 16 * each) * 1024,
            long: (5000 + 48 * each) * 1024 })) });
    const { each, start, least, most } = slopeOf(side('a', [950, 1300, 951]).rounds);
    assert.deepEqual([each, start, least, most].map(Math.round), [951, 5000, 950, 1300]);
    const lines = slopeLines([side('a', [950, 960, 951]), side('b', [851, 850, 900])]);
    assert.match(lines[0], /^951 KB a MB \(rounds 950 to 960\), 4\.9 MB to start {2}a$/);
    assert.equal(lines[2], 'the second makes LESS a MB: -10.5 %');
    assert.match(slopeLines([side('a', [950, 960, 951]), side('b', [851, 850, 955])])[2],
        /^no difference told: -10\.5 %, within the rounds' own spread$/);
    assert.match(slopeLines([side('a', [871, 873, 872]), side('a', [850, 851, 849])])[2],
        /^no difference told: -2\.5 %, less than the 4 % told apart$/);
});
