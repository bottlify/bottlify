/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/make-pe.mjs';

/** A program that exits at once: what is under test is the volume it starts on. */
const exitAtOnce = ()=>buildExe({
    imports: { 'KERNEL32.dll': ['ExitProcess'] },
    code: ({ iat })=>[0x6a, 0x00, 0xff, 0x15, ...u32(iat('ExitProcess'))],
});

/** @param {number} value */
function u32(value){
    return [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff];
}

/** @param {any} app @param {string} path */
const bytesAt = (app, path)=>[...app.session.export()
    .find((/** @type {any} */ file)=>file.path.toLowerCase() === path.toLowerCase())?.bytes ?? []];

test('first-run files start a run where the session has nothing, and give way to what it saved',
    { timeout: 60000 }, async t=>{
        // A save brought from another installation: the session already has
        // its own save.dat, and no options.ini yet.
        const app = await createApp({
            executable: exitAtOnce(),
            imagePath: 'C:\\App\\game.exe',
            storage: { load: async()=>({ files: [{ path: 'C:\\App\\save.dat',
                bytes: Uint8Array.of(9) }] }) },
            firstRunFiles: [
                { path: 'C:\\App\\save.dat', bytes: Uint8Array.of(1) },
                { path: 'C:\\App\\options.ini', bytes: Uint8Array.of(2) },
            ],
        });
        t.after(()=>app.dispose());
        await app.run({ maxTurns: 20000, timeoutMs: 20000 });

        assert.deepEqual(bytesAt(app, 'C:\\App\\save.dat'), [9], 'the session\'s own save wins');
        assert.deepEqual(bytesAt(app, 'C:\\App\\options.ini'), [2],
            'a file the session lacks comes from the first-run files');
    });
