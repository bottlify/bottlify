/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { carried } from './package-code.mjs';

const at = (/** @type {string} */ name)=>`/a/tree/modules/cork/src/${name}`;

test('the references in JavaScript are found in a package by what was written of them', ()=>{
    for (const name of ['emit/region.js', 'emit/integer.js', 'interp.js', 'interp64.js',
        'decode/decoder.js', 'ir.js', 'ir-simd.js', 'region-module.js', 'region-switch64.js'])
    {
        assert.match(carried(new Map([[at(name), 7]]), {}).problems.join(), /7 bytes of it/, name);
        assert.deepEqual(carried(new Map([[at(name), 0]]), {}).problems, [], 'only looked at');
    }
    assert.deepEqual(carried(new Map([[at('decode/mode.js'), 9], [at('interp-wasm.js'), 9],
        [at('region-hash.js'), 9], ['/a/tree/modules/core/src/emit/region.js', 9]]), {}).problems, []);
});

test('what is owed is said, stands for itself alone, and leaves the list as it is paid', ()=>{
    const owed = { 'decode/table.js': 'somebody asks' };
    const held = new Map([[at('decode/table.js'), 5]]);
    assert.deepEqual(carried(held, owed),
        { problems: [], owes: ['cork/src/decode/table.js: 5 bytes, as somebody asks'] });
    assert.equal(carried(new Map([...held, [at('interp.js'), 5]]), owed).problems.length, 1);
    assert.match(carried(new Map([[at('engine.js'), 5]]), owed).problems.join(), /carried no more/);
    assert.equal(carried(new Map(), {}).problems.length, 1, 'a build that told nothing is no pass');
});
