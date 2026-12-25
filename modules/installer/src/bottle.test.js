/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A made setup run to its end, its bottle taken, kept and started: what the setup wrote about where
 * the program is - the path in its registry, beside the Program Files it asked Windows for - is
 * true of the bottle, on a 32-bit and a 64-bit machine. The bottle is all of C:, mounted as C:
 * (`placementOf`), so no path has to be rewritten.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../../core/src/app.js';
import { fileFetcher } from '../../../tools/lib/btl.mjs';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';
import { fakeDirectory } from './directory.fixture.js';
import { collectFrom, placementOf, prefixOptions, saveBottle } from './index.js';

const HKEY_LOCAL_MACHINE = 0x80000002;
const REG_SZ = 1;
const KEY_ALL_ACCESS = 0xf003f;
const [KEY, VALUE] = ['SOFTWARE\\Made\\Program', 'SetupPath'];
const PROGRAM = 'program.exe';

/** @param {number} value */
const u32 = value=>[0, 8, 16, 24].map(at=>(value >>> at) & 0xff);
/** @param {string} text */
const ansi = text=>[...Buffer.from(`${text}\0`, 'latin1')];

/** @typedef {{ iat: (name: string) => number, at: (name: string) => number }} Places */

/**
 * A stdcall import called with these arguments, dwords or bytes that push one.
 *
 * @param {Places} places @param {string} name @param {(number | number[])[]} args
 */
const call = ({ iat }, name, args)=>[
    ...[...args].reverse().flatMap(arg=>(Array.isArray(arg) ? arg : [0x68, ...u32(arg)])),
    0xff, 0x15, ...u32(iat(name))];
/** push dword [address] @param {number} address */
const held = address=>[0xff, 0x35, ...u32(address)];

/** Starts the program from the folder the registry names, and exits 0 only if it is there. */
const program = buildExe({
    imports: { 'ADVAPI32.dll': ['RegOpenKeyExA', 'RegQueryValueExA'],
        'KERNEL32.dll': ['SetCurrentDirectoryA', 'GetFileAttributesA', 'ExitProcess'] },
    data: { key: ansi(KEY), value: ansi(VALUE), name: ansi(PROGRAM), handle: u32(0),
        path: new Array(260).fill(0), room: u32(260) },
    codeSize: 0x100,
    code: places=>[
        ...call(places, 'RegOpenKeyExA', [HKEY_LOCAL_MACHINE, places.at('key'), 0, KEY_ALL_ACCESS,
            places.at('handle')]),
        ...call(places, 'RegQueryValueExA', [held(places.at('handle')), places.at('value'), 0, 0,
            places.at('path'), places.at('room')]),
        ...call(places, 'SetCurrentDirectoryA', [places.at('path')]),
        ...call(places, 'GetFileAttributesA', [places.at('name')]),
        0x40, 0x0f, 0x94, 0xc0, 0x0f, 0xb6, 0xc0,         // inc eax; sete al; movzx eax, al
        ...call(places, 'ExitProcess', [[0x50]]),
    ],
});

/** Copies the program under the folder Windows says is Program Files and writes down where. */
const setup = buildExe({
    imports: { 'ADVAPI32.dll': ['RegCreateKeyA', 'RegSetValueExA'],
        'KERNEL32.dll': ['ExpandEnvironmentStringsA', 'CreateDirectoryA', 'CopyFileA', 'lstrcatA',
            'lstrlenA', 'ExitProcess'] },
    data: { key: ansi(KEY), value: ansi(VALUE), template: ansi('%ProgramFiles%\\Made'),
        source: ansi(`C:\\Install\\${PROGRAM}`), slash: ansi(`\\${PROGRAM}`), handle: u32(0),
        path: new Array(260).fill(0) },
    codeSize: 0x140,
    code: places=>[
        ...call(places, 'ExpandEnvironmentStringsA', [places.at('template'), places.at('path'),
            260]),
        ...call(places, 'CreateDirectoryA', [places.at('path'), 0]),
        ...call(places, 'RegCreateKeyA', [HKEY_LOCAL_MACHINE, places.at('key'),
            places.at('handle')]),
        ...call(places, 'lstrlenA', [places.at('path')]),
        0x40, 0x50,                                       // inc eax; push eax: the bytes
        ...call(places, 'RegSetValueExA', [held(places.at('handle')), places.at('value'), 0,
            REG_SZ, places.at('path')]),
        ...call(places, 'lstrcatA', [places.at('path'), places.at('slash')]),
        ...call(places, 'CopyFileA', [places.at('source'), places.at('path'), 0]),
        ...call(places, 'ExitProcess', [0]),
    ],
});

/** A file handle over bytes, as far as the fetcher reads one. @param {Uint8Array} bytes */
const heldInMemory = bytes=>({
    /** @param {Uint8Array} into @param {number} offset @param {number} length @param {number} position */
    read: async(into, offset, length, position)=>{
        const part = bytes.subarray(position, position + length);
        into.set(part, offset);
        return { bytesRead: part.length, buffer: into };
    },
});

for (const [machine, folder] of /** @type {['x86' | 'amd64', string][]} */ (
    [['x86', 'Program Files'], ['amd64', 'Program Files (x86)']]))
{
    test(`a path a setup writes of its program is where the bottle has it, ${machine}`,
        { timeout: 60000 }, async t=>{
            const media = { name: 'Setup.exe', bytes: setup,
                files: [{ name: PROGRAM, bytes: program }] };
            const { executable, imagePath, storage } = prefixOptions(media);
            const installing = await createApp({ executable, imagePath, machine, storage: null,
                files: await storage.load() });
            t.after(()=>installing.dispose());
            assert.equal(await installing.run({ timeoutMs: 50000 }), 0);
            const prefix = collectFrom(/** @type {any} */ (installing), media);
            assert.equal(prefix.entry, `${folder}\\Made\\${PROGRAM}`);

            const directory = fakeDirectory();
            const { manifest } = await saveBottle({ prefix, id: 'made',
                directory: /** @type {any} */ (directory) });
            const container = directory.entries.get('made').entries.get('bundle.btl').bytes();
            const placement = placementOf(/** @type {any} */ (manifest));
            const started = await createApp({ executable: program, machine, storage: null,
                imagePath: placement.imagePath,
                bundle: { prefix: placement.prefix, store: null, prefetch: false,
                    fetch: fileFetcher(/** @type {any} */ (heldInMemory(container))) } });
            t.after(()=>started.dispose());
            assert.equal(await started.run({ timeoutMs: 50000 }), 0,
                'the program is in the folder its registry names');
        });
}
