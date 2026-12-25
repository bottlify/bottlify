/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { openglRoutines, routinesModule } from '../../../../scripts/build-opengl-routines.mjs';
import { builtRoutines } from './opengl-libraries.js';

test('the OpenGL routines the build laid out are those their source makes', async()=>{
    const text = await readFile(new URL('./opengl-routines.js', import.meta.url), 'utf8');
    assert.ok(text.replaceAll('\r\n', '\n') === routinesModule(),
        'src/layers/graphics/seam/opengl-routines.js is stale: npm run build');
    const built = builtRoutines();
    const made = openglRoutines();
    assert.ok(made.length > 100, `${made.length} routines`);
    assert.deepEqual(Object.keys(built), made.map(([name])=>name));
    for (const [name, code] of made)
    {
        assert.deepEqual(built[name], code, name);
    }
});
