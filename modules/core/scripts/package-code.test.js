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

test('and the renderers of Direct3D in JavaScript are, by whatever brings it', ()=>{
    const graphics = '/a/tree/modules/core/src/layers/graphics/';
    for (const name of ['d3d8/render.js', 'd3d9/values-in-script.fixture.js', 'remote/plays-d3d.js',
        'd3d10/render.js', 'd3d10/geometry.js', 'd3d10/linked-passes.js', 'd3d10/draw-records.js',
        'd3d10/pipeline-description.js', 'd3d10/pipeline-key.js', 'd3d10/pipeline.fixture.js'])
    {
        assert.match(carried(new Map([[graphics + name, 7]]), {}).problems.join(), /7 bytes of it/);
    }
    assert.deepEqual(carried(new Map([[`${graphics}d3d10/bound.js`, 7],
        [`${graphics}remote/plays-d3d10.js`, 7]]), {}).problems, []);
});

test('what is owed is said, stands for itself alone, and leaves the list as it is paid', ()=>{
    const owed = { 'cork/src/decode/table.js': 'somebody asks' };
    const held = new Map([[at('decode/table.js'), 5]]);
    assert.deepEqual(carried(held, owed),
        { problems: [], owes: ['cork/src/decode/table.js: 5 bytes, as somebody asks'] });
    assert.equal(carried(new Map([...held, [at('interp.js'), 5]]), owed).problems.length, 1);
    assert.match(carried(new Map([[at('engine.js'), 5]]), owed).problems.join(), /carried no more/);
    assert.equal(carried(new Map(), {}).problems.length, 1, 'a build that told nothing is no pass');
});
