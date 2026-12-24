/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { globSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT } from '../lib/common.mjs';
import { PACKAGES, asked, filesOf, summaryOf } from './test-stages.mjs';

test('words name stages and packages, none of either is all, and an unknown one is refused', ()=>{
    const all = Object.keys(PACKAGES);
    assert.deepEqual(asked(['unit', 'core']),
        { stages: ['unit'], packages: ['core'], limitMs: 180_000 });
    assert.deepEqual(asked(['integration', '--limit', '20']),
        { stages: ['integration'], packages: all, limitMs: 20_000 });
    assert.deepEqual(asked([]),
        { stages: ['lint', 'unit', 'integration'], packages: all, limitMs: 180_000 });
    assert.throws(()=>asked(['unti']), /'unti' is no stage .* and no package/);
    assert.throws(()=>asked(['unit', '--limit', 'long']), /no number of seconds/);
});

test('every test file of the repository is in one stage of one package', ()=>{
    const listed = Object.keys(PACKAGES).flatMap(name=>['unit', 'integration']
        .flatMap(stage=>filesOf(name, stage).map(file=>join(PACKAGES[name].cwd, file))));
    assert.equal(new Set(listed).size, listed.length, 'none twice');
    const there = globSync(['modules/**/*.{test,itest}.js', 'tools/**/*.{test,itest}.js'],
        { cwd: REPO_ROOT }).filter(file=>!/node_modules|[/\\](?:dist|reports)[/\\]/.test(file));
    assert.deepEqual(there.filter(file=>!listed.includes(file)), []);
});

test('a run over another Cellar than the one needed says so at its end, and one over the right'
    + ' one does not', ()=>{
    const report = ['[unit cork] 3 files, 9 pass, 0 fail, 0 skipped'];
    const line = 'Cellar: how it stands';
    assert.equal(summaryOf({ state: 'right', line }, report), report[0]);
    for (const state of /** @type {const} */ (['wrong', 'not measured']))
    {
        assert.equal(summaryOf({ state, line }, report), `${line}\n${report[0]}`);
    }
});
