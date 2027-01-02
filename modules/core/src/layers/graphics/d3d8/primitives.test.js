/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

/** Every module `entry` loads, itself among them, by its imports. @param {URL} entry */
function loadedBy(entry){
    const seen = new Set([entry.href]);
    for (const at of seen)
    {
        const source = readFileSync(new URL(at), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
        for (const [, path] of source.matchAll(
            /(?:^|\n)\s*(?:import|export)\b[^;]*?from\s*'(\.[^']+)'/g))
        {
            seen.add(new URL(path, at).href);
        }
    }
    return seen;
}

test('OpenGL and Direct3D 10 share the command ring and load no Direct3D 8 renderer', ()=>{
    // The ring's decoder took one function from it, 0.9 MB of source with what it imports.
    const renderer = new URL('./render.js', import.meta.url).href;
    for (const root of ['../opengl/root.js', '../d3d10/device.js'])
    {
        const loaded = loadedBy(new URL(root, import.meta.url));
        assert.ok(loaded.has(new URL('./commands.js', import.meta.url).href), `${root}: the ring`);
        assert.ok(!loaded.has(renderer), `${root} loads d3d8/render.js`);
    }
    assert.ok(loadedBy(new URL('../remote/plays-d3d.js', import.meta.url)).has(renderer),
        'and it is found');
});

test('no device of Direct3D 7 to 9 loads their renderer in JavaScript, nor what draws them', ()=>{
    const renderer = new URL('./render.js', import.meta.url).href;
    for (const root of ['../d3d7/device.js', './device.js', '../d3d9/device.js',
        '../parts/direct3d.js', '../remote/plays-d3d9-rust.js', '../remote/direct3d-here.js'])
    {
        assert.ok(!loadedBy(new URL(root, import.meta.url)).has(renderer), root);
    }
});
