/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The module in the tree is of the sources beside it, and knows nothing of who asks it. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SOURCES, sourceDigest } from '../../../../scripts/build-d3d10-core.mjs';

const module = new WebAssembly.Module(readFileSync(new URL('./d3d10.wasm', import.meta.url)));

test('it is built of the sources: node modules/core/scripts/build-d3d10-core.mjs', ()=>{
    const [digest] = WebAssembly.Module.customSections(module, SOURCES);
    assert.equal(new TextDecoder().decode(digest), sourceDigest());
});

test('it asks its host for nothing', ()=>{
    assert.deepEqual(WebAssembly.Module.imports(module), []);
});
