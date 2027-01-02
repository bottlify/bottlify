/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { closure, moduleAt } from '../checks/loaded-source.mjs';
import { REPO_ROOT } from '../lib/common.mjs';

/** What the gates' and the stand's pages load, a dynamic import of theirs among them. */
const LOADED = ['tools/gates/drawing-device.mjs', 'tools/gates/gl-stages-draw.mjs',
    'tools/gates/gl-texel-draw.mjs', 'tools/gates/gl-core-draw.mjs',
    'tools/gates/gl-depth-draw.mjs', 'tools/gates/gl-language-draw.mjs',
    'tools/gates/kept-textures-draw.mjs', 'tools/gates/d3dx-copy-draw.mjs',
    'tools/bench/arm.js', 'tools/bench/stand.js',
    'tools/bench/stand.worker.js', 'modules/core/test/page/boot.js',
    'modules/core/test/page/boot.worker.js'];

for (const entry of LOADED)
{
    // `node:assert` in a fixture kept the whole stand from loading, which no test of Node's shows.
    test(`${entry} loads nothing only Node has`, ()=>{
        const path = resolve(REPO_ROOT, entry);
        const loaded = closure([path, ...moduleAt(path).lazy]);
        assert.deepEqual(loaded.filter(one=>one.builtins.length > 0)
            .map(one=>`${relative(REPO_ROOT, one.path)}: ${one.builtins.join(', ')}`), []);
    });
}

/** Loaded by a page alone: what they import lies where the page is served it. */
const PAGES = ['drawing-device.mjs', 'gl-core-draw.mjs', 'gl-depth-draw.mjs',
    'gl-language-draw.mjs', 'gl-stages-draw.mjs', 'gl-texel-draw.mjs', 'gl-values-draw.mjs',
    'kept-textures-draw.mjs', 'd3dx-copy-draw.mjs', 'arb-frames-page.mjs'];

test('every gate loads, whatever it imports there under the name it asks for', async()=>{
    const gates = readdirSync(new URL('.', import.meta.url))
        .filter(name=>name.endsWith('.mjs') && !PAGES.includes(name));
    assert.ok(gates.length >= 12, gates.join());
    const failed = (await Promise.all(gates.map(name=>import(new URL(name, import.meta.url).href)
        .then(()=>null, error=>`${name}: ${error.message}`)))).filter(Boolean);
    assert.deepEqual(failed, []);
});
