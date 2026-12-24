/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a file carries past its image - an installer's archive, a signature - is read by whoever
 * asks for it and not by the loader: a program started and a library loaded from a bundle, with
 * 16 MiB behind each, fetch what their images take. The program finds its own there by offset.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { countedBundle, programOf } from '../../../tools/fixtures/file-programs.mjs';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

const MIB = 1 << 20;
const TAIL = 16 * MIB;

/** `image` with `TAIL` bytes past its end, the last of them `mark`.
 * @param {Uint8Array} image @param {number} mark */
function tailed(image, mark){
    const file = new Uint8Array(image.length + TAIL);
    file.set(image);
    file[file.length - 1] = mark;
    return file;
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const [how, options] of /** @type {[string, Record<string, any>][]} */ ([
        ['on its parent\'s thread', {}], ['in a worker of its own', { concurrency: 2 }]]))
    {
        test(`a child and its library are loaded without what lies past their images: ${bits}-bit,`
            + ` ${how}`, { timeout: 60000 }, async()=>{
            const library = tailed(buildExe({ bits, dll: true, imageBase: 0x10000000,
                imports: { 'KERNEL32.dll': ['ExitProcess'] }, code: ()=>[0xb8, 1, 0, 0, 0,
                    ...bits === 64 ? [0xc3] : [0xc2, 12, 0]] }), 7);
            const child = programOf(bits, [
                { call: 'LoadLibraryA', with: [{ text: 'C:\\lib.dll' }], into: 'lib' },
                { peek: 'lib', at: 0 },
                { call: 'CreateFileA', with: [{ text: 'C:\\child.exe' }, 0x80000000 | 0, 7, 0, 3,
                    0, 0], into: 'self' },
                { call: 'SetFilePointer', with: [{ of: 'self' }, -4, 0, 2] },
                { call: 'ReadFile', with: [{ of: 'self' }, { to: 'v:tail' }, 4, { to: 'done' },
                    0] }, { note: 'tail' }], 'C:\\child.bin');
            const { bundle, read, cleanup } = await countedBundle(
                { 'lib.dll': library, 'child.exe': tailed(child, 9) });
            const app = await createApp({ ...options, bundle,
                executable: programOf(bits, [
                    { call: 'CreateProcessA', with: [{ text: 'C:\\child.exe' }, 0, 0, 0, 0, 0, 0, 0,
                        { to: 'v:start' }, { to: 'v:made' }] },
                    { call: 'WaitForSingleObject', with: [{ of: 'made' }, -1] }]) });
            try
            {
                assert.equal(await app.run({ timeoutMs: 30000 }), 0);
                const found = await app.files.read('C:\\child.bin');
                assert.deepEqual([...new Uint32Array(found.buffer, found.byteOffset, 2)],
                    [0x5a4d | library[2] << 16 | library[3] << 24, 9 << 24]);
                assert.ok(read.bytes < 2 * MIB, `${read.bytes} bytes read of ${2 * TAIL}`);
            }
            finally
            {
                await app.dispose();
                await cleanup();
            }
        });
    }
}
