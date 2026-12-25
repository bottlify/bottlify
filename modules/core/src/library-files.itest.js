/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A library of the engine's read as the file it stands as (`withSystemLibraries`) by a program that
 * never loaded it, nor anything that brings its code: an InstallShield setup opens sfc.dll in the
 * system folder to look at it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

/** @param {number} value */
const u32 = value=>[0, 8, 16, 24].map(at=>(value >>> at) & 0xff);

/** Opens the library, reads its first bytes and exits with them. @param {string} path */
const reader = path=>buildExe({
    imports: { 'KERNEL32.dll': ['CreateFileA', 'ReadFile', 'ExitProcess'] },
    data: { path: [...Buffer.from(`${path}\0`, 'latin1')], head: u32(0), count: u32(0) },
    code: ({ iat, at })=>[
        0x6a, 0x00, 0x6a, 0x00, 0x6a, 0x03, 0x6a, 0x00, 0x6a, 0x01, // OPEN_EXISTING, shared read
        0x68, ...u32(0x80000000), 0x68, ...u32(at('path')),
        0xff, 0x15, ...u32(iat('CreateFileA')),
        0x6a, 0x00, 0x68, ...u32(at('count')), 0x6a, 0x02, 0x68, ...u32(at('head')), 0x50,
        0xff, 0x15, ...u32(iat('ReadFile')),
        0xff, 0x35, ...u32(at('head')), 0xff, 0x15, ...u32(iat('ExitProcess')),
    ],
});

test('a library of the engine\'s no one loaded is read as its file', { timeout: 60000 }, async t=>{
    const app = await createApp({ executable: reader('C:\\WINDOWS\\system32\\sfc.dll') });
    t.after(()=>app.dispose());
    assert.equal(await app.run({ timeoutMs: 50000 }), 0x5a4d, 'the MZ of its image');
});
