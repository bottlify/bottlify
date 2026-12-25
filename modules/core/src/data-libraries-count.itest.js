/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { programOf } from '../../../tools/fixtures/file-programs.mjs';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

const FRAME = 0x10000;

test('a report says which libraries were loaded as data, how large and how long held', async t=>{
    const library = buildExe({ dll: true, imageBase: 0x10000000,
        imports: { 'KERNEL32.dll': ['ExitProcess'] },
        data: { carried: new Array(3 * FRAME).fill(7) },
        code: ()=>[0xb8, 1, 0, 0, 0, 0xc2, 12, 0] });
    const load = (/** @type {string} */ into)=>
        ({ call: 'LoadLibraryExA', with: [{ text: 'C:\\lib.dll' }, 0, 2], into });
    const app = await createApp({ files: [{ path: 'C:\\lib.dll', bytes: library }],
        executable: programOf(32, [load('one'), load('two'),
            { call: 'FreeLibrary', with: [{ of: 'one' }], into: 'freed' }]) });
    t.after(()=>app.dispose());
    assert.equal(await app.run({ timeoutMs: 30_000 }), 0);
    const { asData } = app.diagnostics().find(
        (/** @type {any} */ table)=>table.name === 'loader').metrics;
    // Each load is a view of its own, in whole pages.
    const bytes = Math.ceil(library.length / 4096) * 4096;
    assert.deepEqual({ ...asData, largest: asData.largest.map((/** @type {any} */ one)=>
        ({ ...one, ms: one.ms === null ? null : typeof one.ms })) },
    { loaded: 2, bytes: 2 * bytes, held: bytes, mostHeld: 2 * bytes,
        largest: [{ name: 'C:\\lib.dll', bytes, ms: 'number' },
            { name: 'C:\\lib.dll', bytes, ms: null }] });
});
