/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A 64-bit library that lies past 4 GiB is known by its whole address to every function given
 * its handle: named, listed among the process's modules, and let go of, its place free again.
 * A handle cut to a dword named no module.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { programOf } from '../../../tools/fixtures/file-programs.mjs';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

/** Where the library asks to lie, and must: it says it cannot be moved. */
const BASE = 0x160000000;

const library = buildExe({ bits: 64, dll: true, imageBase: BASE,
    imports: { 'KERNEL32.dll': ['ExitProcess'] }, code: ()=>[0xb8, 1, 0, 0, 0, 0xc3] });
{
    const view = new DataView(library.buffer, library.byteOffset);
    const flags = view.getUint32(0x3c, true) + 22;
    view.setUint16(flags, view.getUint16(flags, true) | 1, true); // RELOCS_STRIPPED
}

test('a library past 4 GiB is named, listed and let go of by its handle', { timeout: 60000 },
    async()=>{
        const app = await createApp({ windows: 'auto',
            files: [{ path: 'C:\\lib.dll', bytes: library }],
            executable: programOf(64, [
                { call: 'LoadLibraryA', with: [{ text: 'C:\\lib.dll' }], into: 'lib' },
                { note: 'lib' },
                { call: 'GetModuleFileNameA', with: [{ of: 'lib' }, { to: 'v:name' }, 200],
                    into: 'length' },
                { note: 'length' }, { note: 'name' },
                { call: 'K32EnumProcessModules', with: [-1, { to: 'v:modules' }, 256,
                    { to: 'v:needed' }], into: 'listed' },
                { note: 'listed' },
                { call: 'CreateFileA', with: [{ text: 'C:\\modules.bin' }, 0x40000000, 0, 0, 2, 0,
                    0], into: 'file' },
                { call: 'WriteFile', with: [{ of: 'file' }, { to: 'v:modules' }, { of: 'needed' },
                    { to: 'done' }, 0] },
                { call: 'CloseHandle', with: [{ of: 'file' }] },
                { call: 'FreeLibrary', with: [{ of: 'lib' }], into: 'freed' }, { note: 'freed' },
                { call: 'GetModuleHandleA', with: [{ text: 'lib.dll' }], into: 'gone' },
                { note: 'gone' },
                { call: 'VirtualAlloc', with: [BASE, 0x1000, 0x3000, 4], into: 'free' },
                { note: 'free' }]) });
        try
        {
            assert.equal(await app.run({ timeoutMs: 30000 }), 0);
            const read = async(/** @type {string} */ path)=>{
                const bytes = await app.files.read(path);
                return new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
            };
            const journal = await read('C:\\journal.bin');
            const low = BASE % 2 ** 32;
            assert.deepEqual(Array.from({ length: 7 }, (_, at)=>journal.getUint32(at * 4, true)),
                [low, 'C:\\lib.dll'.length, 0x6c5c3a43, 1, 1, 0, low]);
            const modules = await read('C:\\modules.bin');
            const bases = Array.from({ length: modules.byteLength / 8 },
                (_, at)=>Number(modules.getBigUint64(at * 8, true)));
            assert.ok(bases.includes(BASE), bases.map(base=>base.toString(16)).join(' '));
        }
        finally
        {
            await app.dispose();
        }
    });
