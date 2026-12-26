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
import { PACKAGES, asked, filesOf, summaryOf, untriedOf } from './test-stages.mjs';

test('words name stages and packages, none of either is all, and an unknown one is refused', ()=>{
    const all = Object.keys(PACKAGES);
    assert.deepEqual(asked(['unit', 'core']),
        { stages: ['unit'], packages: ['core'], paths: [], limitMs: 180_000, byRust: false });
    assert.deepEqual(asked(['integration', '--limit', '20']),
        { stages: ['integration'], packages: all, paths: [], limitMs: 20_000, byRust: false });
    assert.deepEqual(asked(['--rust', 'unit', 'core']),
        { stages: ['unit'], packages: ['core'], paths: [], limitMs: 180_000, byRust: true });
    assert.deepEqual(asked([]),
        { stages: ['lint', 'unit', 'integration'], packages: all, paths: [], limitMs: 180_000,
            byRust: false });
    assert.throws(()=>asked(['unti']), /'unti' is no stage .*, no package .* and no path/);
    assert.throws(()=>asked(['unit', '--limit', 'long']), /no number of seconds/);
});

test('a path names the tests under it, of both stages, and none of a neighbour', ()=>{
    const folder = 'modules/core/src/layers/log';
    const at = join(REPO_ROOT, folder);
    assert.deepEqual(asked([at]), { stages: ['unit', 'integration'],
        packages: Object.keys(PACKAGES), paths: [folder], limitMs: 180_000, byRust: false });
    assert.deepEqual(asked(['unit', at]).stages, ['unit']);
    assert.throws(()=>asked([join(REPO_ROOT, 'modules/core/src/no-such')]), /no path there is/);
    const found = filesOf('core', 'unit', [folder]);
    assert.ok(found.length > 0);
    assert.deepEqual(found, filesOf('core', 'unit').filter(file=>
        file.replaceAll('\\', '/').startsWith('src/layers/log/')));
    assert.deepEqual(filesOf('cork', 'unit', [folder]), []);
    assert.deepEqual(filesOf('core', 'unit', ['modules/core/src/layers/lo']), []);
    const file = 'tools/run/test-stages.test.js';
    assert.deepEqual(filesOf('tools', 'unit', [file]), [file]);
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

test('the files whose hosts the Rust made nothing in are named, with why', ()=>{
    assert.deepEqual(untriedOf([
        { file: 'b', regions: 0 }, { file: 'b', regions: 1 },
        { file: 'a', regions: 0 },
        { file: 'd', java: ['store', 'leafBytes'] }, { file: 'd', java: ['store'] },
        { file: 'c', regions: 1 }, { file: 'c', java: ['translateFirst'] }]),
    ['  a: no code made', '  c: some by the JavaScript (translateFirst)',
        '  d: by the JavaScript (leafBytes, store)']);
    assert.deepEqual(untriedOf([]), []);
});
