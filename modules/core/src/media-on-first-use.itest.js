/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

/** @param {number} value */
const u32 = value=>[value & 255, value >>> 8 & 255, value >>> 16 & 255, value >>> 24 & 255];

test('a program that decodes nothing never builds the decoder', { timeout: 60_000 }, async t=>{
    // Bytes that are not wasm: any attempt to instantiate them leaves an issue
    // in the layer's report, so an eager build shows here without the binary.
    const app = await createApp({
        executable: buildExe({
            imports: { 'KERNEL32.dll': ['ExitProcess'] },
            code: ({ iat })=>[0x6a, 0, 0xff, 0x15, ...u32(iat('ExitProcess'))],
        }),
        imagePath: 'C:\\App\\quiet.exe',
        media: { wasmBytes: new Uint8Array([0, 1, 2]).buffer },
    });
    t.after(()=>app.dispose());
    await app.run({ timeoutMs: 30_000 });
    for (let turn = 0; turn < 20; turn++)
    {
        await new Promise(resolve=>setImmediate(resolve));
    }
    const media = app.diagnostics().find((/** @type {any} */ layer)=>layer.name === 'media');
    assert.equal(media.status, 'created');
    assert.deepEqual(media.issues, []);
    assert.equal(app.media.instance(), null);
});
