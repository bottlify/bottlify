/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** What kernel32 exports at one width alone, asked by a program of each. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { JOURNAL, programOf, wordsOf } from '../../../tools/fixtures/file-programs.mjs';

for (const bits of /** @type {(32 | 64)[]} */ ([32, 64]))
{
    for (const windows of /** @type {const} */ (['winxp', 'win7', 'win10']))
    {
        test(`RtlCompareMemory is ntdll's in a ${bits}-bit ${windows} kernel32: ${bits === 64}`,
            { timeout: 60000 }, async t=>{
                const app = await createApp({ ...bits === 64 ? { machine: 'amd64' } : {}, windows,
                    executable: programOf(bits, [
                        { call: 'GetModuleHandleA', with: [{ text: 'kernel32.dll' }], into: 'k' },
                        { call: 'GetProcAddress', with: [{ of: 'k' }, { text: 'RtlCompareMemory' }],
                            into: 'status' }, { note: 'status' },
                        ...bits === 64 ? [
                            { call: 'RtlCompareMemory', with: [{ text: 'same, then' },
                                { text: 'same, not' }, 10], into: 'status' }, { note: 'status' },
                        ] : [],
                    ]) });
                t.after(()=>app.dispose());
                assert.equal(await app.run({ timeoutMs: 50000 }), 0);
                const [address, matched] = wordsOf(await app.files.read(JOURNAL)) ?? [];
                assert.equal(address !== 0, bits === 64);
                assert.equal(matched, bits === 64 ? 6 : undefined);
            });
    }
}
