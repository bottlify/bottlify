/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

/**
 * V8 keeps a list made of a number past the small integers - a mask of all ones - as bare
 * doubles, and makes a number at each read of it: one a draw. Its own answer is asked in a
 * child run with `--allow-natives-syntax`.
 */
test('no state is kept in a list whose every read makes a number', ()=>{
    const script = `
        import { createDefaultState, stateList } from './state.js';
        const doubles = list=>%HasDoubleElements(list);
        const state = createDefaultState({ width: 8, height: 8, doubleBuffered: true,
            depthBits: 24 });
        console.log(JSON.stringify({
            plain: doubles([0xffffffff]),
            list: doubles(stateList([0xffffffff, 0.5])),
            values: stateList([0xffffffff, 0.5]),
            states: state.size,
            kept: [...state].filter(([, { values }])=>doubles(values)).map(([query])=>query),
        }));`;
    const out = execFileSync(process.execPath, ['--allow-natives-syntax', '--input-type=module',
        '-e', script], { encoding: 'utf8', cwd: import.meta.dirname });
    const { states, ...said } = JSON.parse(out);
    assert.ok(states > 100, `${states} states looked at`);
    assert.deepEqual(said, { plain: true, list: false, values: [0xffffffff, 0.5], kept: [] });
});
