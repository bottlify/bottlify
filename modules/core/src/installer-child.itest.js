/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An installer runs as any process does, whatever its file is called: one
 * named `oalinst.exe` that puts a library into system32 leaves it there for the
 * program that started it to load.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

/** @param {number} value */
const u32 = value=>[value & 255, value >>> 8 & 255, value >>> 16 & 255, value >>> 24 & 255];
/** @param {string} text */
const ascii = text=>[...text].map(character=>character.charCodeAt(0)).concat(0);

test('a child named oalinst.exe runs, and the library it installs is found by its parent',
    { timeout: 60000 }, async t=>{
        const library = buildExe({
            dll: true,
            imports: { 'KERNEL32.dll': ['ExitProcess'] },
            code: ()=>[0xb8, ...u32(1), 0xc2, 0x0c, 0x00], // DllMain: mov eax, TRUE; ret 12
        });
        // The installer: copies its payload into system32, as OpenAL's does.
        const installer = buildExe({
            imports: { 'KERNEL32.dll': ['CopyFileA', 'ExitProcess'] },
            data: {
                from: ascii('C:\\App\\payload.dll'),
                to: ascii('C:\\WINDOWS\\system32\\oalfake.dll'),
            },
            code: ({ iat, at })=>[
                0x6a, 0, 0x68, ...u32(at('to')), 0x68, ...u32(at('from')),
                0xff, 0x15, ...u32(iat('CopyFileA')),
                0x6a, 0, 0xff, 0x15, ...u32(iat('ExitProcess'))],
        });
        // The program: runs the installer, waits, loads what it left; exits 0 if found.
        const parent = buildExe({
            imports: { 'KERNEL32.dll': ['CreateProcessA', 'WaitForSingleObject', 'LoadLibraryA',
                'ExitProcess'] },
            data: {
                command: ascii('C:\\App\\oalinst.exe'),
                name: ascii('oalfake.dll'),
                startup: [...u32(68), ...new Array(64).fill(0)],
                info: new Array(16).fill(0),
            },
            codeSize: 0x80,
            code: ({ iat, at })=>[
                0x68, ...u32(at('info')), 0x68, ...u32(at('startup')),
                0x6a, 0, 0x6a, 0, 0x6a, 0, 0x6a, 0, 0x6a, 0, 0x6a, 0,
                0x68, ...u32(at('command')), 0x6a, 0,
                0xff, 0x15, ...u32(iat('CreateProcessA')),
                0x6a, 0xff, 0xff, 0x35, ...u32(at('info')),
                0xff, 0x15, ...u32(iat('WaitForSingleObject')),
                0x68, ...u32(at('name')), 0xff, 0x15, ...u32(iat('LoadLibraryA')),
                0x85, 0xc0, 0x0f, 0x94, 0xc0, 0x0f, 0xb6, 0xc0, // eax = (eax == 0)
                0x50, 0xff, 0x15, ...u32(iat('ExitProcess'))],
        });
        const app = await createApp({
            executable: parent,
            imagePath: 'C:\\App\\parent.exe',
            storage: { load: async()=>({ files: [
                { path: 'C:\\App\\oalinst.exe', bytes: installer },
                { path: 'C:\\App\\payload.dll', bytes: library }] }) },
        });
        t.after(()=>app.dispose());
        assert.equal(await app.run({ timeoutMs: 60_000 }), 0,
            'the installer ran, and its library is in system32');
    });
