/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { verdictOf } from './replaced-code.mjs';

test('code kept beside a sleeping thread alone is this cause, and no other is taken for it', ()=>{
    assert.match(verdictOf(0.2, 8.7), /is kept while a thread sleeps/);
    assert.match(verdictOf(8.7, 8.7), /not this cause/);
    assert.match(verdictOf(0.2, 0.2), /let go of/);
});

test('the page\'s modules are wasm an engine takes, and their functions answer', ()=>{
    const page = readFileSync(new URL('./replaced-code/index.html', import.meta.url), 'utf8');
    const source = /function moduleOf[\s\S]*?\n\}\n/.exec(page)?.[0];
    const moduleOf = new Function(`${source} return moduleOf;`)();
    const { exports } = new WebAssembly.Instance(new WebAssembly.Module(moduleOf(3, 5, 200)));
    assert.deepEqual(Object.keys(exports), ['f0', 'f1', 'f2']);
    let x = 2;
    for (let k = 0; k < 200; k++)
    {
        x = Math.imul(x + (6 + k & 63), 2);
    }
    assert.equal(/** @type {any} */ (exports).f1(2), x, 'f1 of 2, each step told here');
});
