/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A bottle smaller than its first process is refused at once, as a process the
 * machine has no room for always is.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

/** @param {number} value */
const u32 = value=>[value & 255, value >>> 8 & 255, value >>> 16 & 255, value >>> 24 & 255];

/** @param {number} memorySize */
function start(memorySize){
    return createApp({
        executable: buildExe({
            imports: { 'KERNEL32.dll': ['ExitProcess'] },
            code: ({ iat })=>[0x6a, 0, 0xff, 0x15, ...u32(iat('ExitProcess'))],
        }),
        imagePath: 'C:\\App\\quiet.exe',
        memorySize,
    });
}

test('a bottle too small for its first process reports the refused placement', async()=>{
    await assert.rejects(start(4 << 20), {
        code: 'MACHINE_MEMORY',
        // Whichever of a process's first places it is that the bottle has no room for.
        message: /(log: .*? |tables \()[1-9]\d* bytes/,
    });
});

for (const size of [32, 64])
{
    test(`the same program runs in ${size} MiB without a startup reservation`, async t=>{
        const app = await start(size << 20);
        t.after(()=>app.dispose());
        t.diagnostic('guest bytes at start: ' + app.runCache().account.kinds.guest.bytes);
        const cpu = app.diagnostics().find((/** @type {any} */ layer)=>layer.name === 'cpu');
        t.diagnostic('frame bytes at start: ' + cpu.metrics.guestMemory.given);
        assert.equal(await app.run(), 0);
    });
}
