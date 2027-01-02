/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { framesProgram } from '../../fixtures/d3d9-frames-program.mjs';
import { glFramesProgram } from '../../fixtures/gl-frames-program.mjs';

test('the page plays the frames programs as tools/fixtures builds them', async()=>{
    const page = await readFile(new URL('./engine-held.html', import.meta.url), 'utf8');
    const text = /const PROGRAMS = (\{[^}]*\});/.exec(page)?.[1] ?? '';
    const shape = { frames: 0x7fffffff, draws: 50 };
    for (const [name, program] of Object.entries({ d3d9: framesProgram(shape),
        gl: glFramesProgram(shape) }))
    {
        // Its lines of letters, up to the comma that ends them.
        const lines = new RegExp(`${name}:\\n([^,]*),`).exec(text)?.[1] ?? '';
        const letters = [...lines.matchAll(/'([^']*)'/g)].map(([, line])=>line).join('');
        assert.ok(letters.length > 0, name);
        const packed = Buffer.from(letters, 'base64');
        assert.deepEqual(new Uint8Array(gunzipSync(packed)), new Uint8Array(program), name);
    }
});
