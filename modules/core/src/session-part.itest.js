/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A file of the bundle's a program wrote a word into, saved whole: what of it is not here is
 * fetched as it is saved, by the thread that holds the volume, wherever the program runs.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launched } from '../../../tools/fixtures/launched-program.mjs';
import { createApp } from './app.js';
import { countedBundle, patterned, programOf } from '../../../tools/fixtures/file-programs.mjs';

const SIZE = 3 << 20;

for (const [how, options] of /** @type {[string, Record<string, any>][]} */ ([
    ['on the engine\'s thread', {}], ['in a worker of its own', { across: true }]]))
{
    test(`a bundle's file a program ${how} wrote a word into is saved whole`,
        { timeout: 60000 }, async t=>{
            const source = await countedBundle({ 'data.bin': patterned(SIZE) }, { local: false });
            t.after(()=>source.cleanup());
            /** @type {Uint8Array | undefined} */
            let saved;
            /** @type {string[]} */
            const losses = [];
            const app = await createApp((options.across ? launched : (/** @type {any} */ own)=>own)({
                bundle: source.bundle,
                storage: { load: async()=>null, save: async(/** @type {any} */ session)=>{
                    // Long enough for the run to be let go of meanwhile.
                    await new Promise(resolve=>setTimeout(resolve, 200));
                    for (const file of session.files)
                    {
                        if (/data\.bin$/i.test(file.path))
                        {
                            saved = file.read ? await file.read() : file.bytes;
                        }
                    }
                } },
                executable: programOf(32, [
                    { call: 'CreateFileA', into: 'f', with: [{ text: 'C:\\data.bin' },
                        0xc0000000 | 0, 7, 0, 3, 0, 0] },
                    { call: 'MulDiv', with: [77, 1, 1], into: 'put' },
                    { call: 'SetFilePointer', with: [{ of: 'f' }, 0x180000, 0, 0] },
                    { call: 'WriteFile', with: [{ of: 'f' }, { to: 'v:put' }, 4,
                        { to: 'done' }, 0] }]) }));
            app.on('loss', (/** @type {any} */ loss)=>losses.push(loss.detail));
            assert.equal(await app.run({ timeoutMs: 50000 }), 0);
            // At once: the last save reads the file while the machine goes.
            await app.dispose();
            const expected = patterned(SIZE).slice();
            new DataView(expected.buffer).setUint32(0x180000, 77, true);
            assert.deepEqual(losses.filter(detail=>/data\.bin/.test(detail)), []);
            assert.ok(saved && Buffer.from(saved).equals(expected), 'as the program left it');
        });
}
