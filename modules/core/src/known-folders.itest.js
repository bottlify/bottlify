/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a program finds of the known folders in a new profile: the path of each it asks for, by
 * the older call and the newer, and the directory there. A player built its data folder from
 * LocalAppDataLow's path, had none, and called itself until its stack was gone.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { at, held, run, widthProgram } from '../../../tools/fixtures/width-program.mjs';

/** FOLDERID_LocalAppDataLow and FOLDERID_Documents, as they lie in memory. */
const LOW = [0xa4, 0xa1, 0x20, 0xa5, 0x80, 0x17, 0xf6, 0x4f, 0xbd, 0x18, 0x16, 0x73, 0x43, 0xc5,
    0xaf, 0x16];
const DOCUMENTS = [0xd0, 0x9a, 0xd3, 0xfd, 0x8f, 0x23, 0xaf, 0x46, 0xad, 0xb4, 0x6c, 0x85, 0x48,
    0x03, 0x69, 0xc7];
const CSIDL_PERSONAL = 5;
const DIRECTORY = 0x10;

// XP has no SHGetKnownFolderPath: no program that names it starts there.
for (const [windows, bits] of /** @type {const} */ ([
    ['win7', 32], ['win7', 64], ['win10', 64]]))
{
    test(`the known folders of a new profile, ${windows}, ${bits}-bit`, async()=>{
        const program = widthProgram(bits, {
            imports: { 'KERNEL32.dll': ['ExitProcess', 'GetFileAttributesW', 'lstrcmpW'],
                'SHELL32.dll': ['SHGetKnownFolderPath', 'SHGetFolderPathW'] },
            data: { low: LOW, documents: DOCUMENTS, path: 8, older: 600 },
        }, w=>{
            w.call('SHGetKnownFolderPath', [at('low'), 0, 0, at('path')]);
            w.fold();
            w.call('GetFileAttributesW', [held('path')]);
            w.fold();
            w.call('SHGetKnownFolderPath', [at('documents'), 0, 0, at('path')]);
            w.fold();
            w.call('GetFileAttributesW', [held('path')]);
            w.fold();
            w.call('SHGetFolderPathW', [0, CSIDL_PERSONAL, 0, 0, at('older')]);
            w.fold();
            w.call('lstrcmpW', [held('path'), at('older')]);
            w.fold();
            w.exit();
        });
        const { code } = await run(program, /^$/, { windows,
            ...bits === 64 ? { machine: 'amd64' } : {} });
        const expected = [0, DIRECTORY, 0, DIRECTORY, 0, 0]
            .reduce((sum, value)=>Math.imul(sum, 31) + value | 0, 0) >>> 0;
        assert.equal(code, expected);
    });
}
