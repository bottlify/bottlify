/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { packageFiles } from '../../modules/core/scripts/package-files.mjs';
import { REPO_ROOT } from '../lib/common.mjs';
import { referencesReached, wrongWith } from './check-reference-tests.mjs';

const root = mkdtempSync(join(tmpdir(), 'reference-tests-'));
after(()=>rmSync(root, { recursive: true }));
const src = join(root, 'modules', 'core', 'src');
const files = {
    'product.js': 'import { old } from \'./old.js\';\nexport const draw = ()=>old;',
    'old.js': 'export const old = 1;',
    'rooms.fixture.js': 'import { old } from \'./old.js\';\nexport const rooms = old;',
    'direct.test.js': 'import { old } from \'./old.js\';\nold;',
    'through.test.js': 'import { rooms } from \'./rooms.fixture.js\';\nrooms;',
    'later.test.js': 'const { old } = await import(\'./old.js\');\nold;',
    'says.test.js': '// reference: the Rust is held to its numbers\nimport { old } from \'./old.js\';'
        + '\nold;',
    'says-nothing.test.js': '// reference: x\nimport { old } from \'./old.js\';\nold;',
    // What the product itself imports is the product's to answer for.
    'product.test.js': 'import { draw } from \'./product.js\';\ndraw;',
    'typed.test.js': '/** @type {import(\'./old.js\').old} */\nexport const one = 1;',
};
for (const [name, text] of Object.entries(files))
{
    mkdirSync(dirname(join(src, name)), { recursive: true });
    writeFileSync(join(src, name), text);
}
writeFileSync(join(root, 'modules', 'core', 'package.json'), '{"name":"@bottlify/core"}');

test('a test that reaches what no package has is found, by a fixture and an import() too', ()=>{
    const found = referencesReached(root,
        { held: new Set([join(src, 'product.js')]), sources: src, from: [src] });
    const name = (/** @type {string} */ one)=>`modules/core/src/${one}.test.js`;
    assert.deepEqual([...found.keys()].sort(),
        ['direct', 'later', 'says-nothing', 'says', 'through'].map(name));
    assert.deepEqual(found.get(name('through'))?.references, ['modules/core/src/old.js']);
    const empty = { product: [], beside: [], own: [], loads: [], harness: [] };
    assert.deepEqual(wrongWith(found, empty).map(line=>line.split(':')[0]).sort(),
        ['direct', 'later', 'says-nothing', 'through'].map(name));
    const listed = { ...empty, product: ['direct', 'later'].map(name),
        loads: ['says-nothing', 'through'].map(name) };
    assert.deepEqual(wrongWith(found, listed), []);
    assert.match(wrongWith(found, { ...listed, own: [name('says')] }).join(), /says why itself/);
    assert.match(wrongWith(found, { ...listed, own: [name('product')] }).join(), /no reference/);
    assert.match(wrongWith(found, { ...listed, own: [name('direct')] }).join(), /twice/);
});

test('the package\'s files are told: the product\'s in it, the old renderers not', async()=>{
    const held = await packageFiles();
    const graphics = join(REPO_ROOT, 'modules', 'core', 'src', 'layers', 'graphics');
    for (const file of ['module.js', 'd3d9-core/adapter.mjs', 'd3d10-core/live.mjs',
        'opengl-core/live/device.mjs'])
    {
        assert.ok(held.has(join(graphics, file)), file);
    }
    for (const file of ['d3d8/render.js', 'd3d10/render.js', 'opengl/gpu.js',
        'gdi/reference/context.js'])
    {
        assert.ok(!held.has(join(graphics, file)), file);
    }
});
