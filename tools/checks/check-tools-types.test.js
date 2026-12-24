/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { faultsIn, judge } from './check-tools-types.mjs';

const line = (/** @type {string} */ file, code = 'TS7006', text = 'Parameter')=>
    `${file}(3,7): error ${code}: ${text}`;

test('the compiler\'s errors are read one each, another program\'s module left out', ()=>{
    assert.deepEqual(faultsIn([line('tools/a.mjs'), '  Type A is not B.',
        line('tools/b.mjs', 'TS2307', "Cannot find module 'electron' or its"),
        line('tools/b.mjs', 'TS2307', "Cannot find module './gone.js' or its")].join('\r\n')),
    [{ file: 'tools/a.mjs', line: 3, code: 'TS7006', text: 'Parameter' },
        { file: 'tools/b.mjs', line: 3, code: 'TS2307',
            text: "Cannot find module './gone.js' or its" }]);
});

test('a name that is gone, a missing argument and any error in a gate fail whatever the'
    + ' baseline says', ()=>{
    const faults = faultsIn([line('tools/run/a.mjs', 'TS2459', 'fromHalf is not exported'),
        line('tools/run/a.mjs', 'TS2554', 'Expected 5 arguments'), line('tools/gates/b.mjs'),
        line('modules/core/src/c.js')].join('\n'));
    const { wrong, lower } = judge(faults, { 'tools/run/a.mjs': 9, 'tools/gates/b.mjs': 9 });
    assert.equal(wrong.filter(one=>/:3: TS/.test(one)).length, 4);
    assert.deepEqual(lower, {});
});

test('the baseline holds the rest: more fails, fewer asks to be written, none is raised', ()=>{
    const faults = faultsIn([line('tools/a.mjs'), line('tools/a.mjs'), line('tools/b.mjs')]
        .join('\n'));
    assert.deepEqual(judge(faults, { 'tools/a.mjs': 2, 'tools/b.mjs': 1 }).wrong, []);
    const { wrong, lower } = judge(faults, { 'tools/a.mjs': 1, 'tools/b.mjs': 3, 'gone.mjs': 1 });
    assert.match(wrong.join('\n'), /a\.mjs: 2 type errors, the baseline 1/);
    assert.match(wrong.join('\n'), /b\.mjs: 1 type errors, fewer than the baseline 3/);
    assert.deepEqual(lower, { 'tools/a.mjs': 1, 'tools/b.mjs': 1 });
});

test('a file that does not parse is said alone, and no baseline is lowered for it', ()=>{
    const baseline = { 'tools/a.mjs': 3 };
    const said = 'tools/b.mjs(7,1): error TS1128: Declaration expected.';
    const { wrong, lower } = judge(faultsIn(said), baseline);
    assert.deepEqual(wrong, ['tools/b.mjs:7: TS1128 Declaration expected.',
        'types not read, in any file: mend that first']);
    assert.deepEqual(lower, baseline);
});
